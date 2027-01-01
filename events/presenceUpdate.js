import { registerInvalidator, publishInvalidate } from '../core/cache-bus.js';
import { isDashboardProcess } from '../utils/process-role.js';
import { Events, ActivityType } from 'discord.js';
import logger from '../utils/logger.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import pool from '../utils/db.js';
import { crossPollinateStreamer } from '../utils/streamer-cross-pollinate.js';
import { memberHasHandAddedSubscription } from '../utils/hand-added-subscription.js';
import { syncLinkedPlatforms } from '../core/streamer-sync.js';
import { findBlockedStreamer, isDiscordUserBlocked } from '../core/streamer-blocklist.js';
import { normalizeAutoTrackConfig, streamingActivity, parseYouTubeStreamUrl, twitchSkipScope, isTwitchChannelUrl, twitchLoginFromUrl } from '../core/auto-track-rules.js';
import { autoTrackYouTube, sweepLinkedKick, grantStreamerRoleIfEnabled } from '../core/auto-track-platforms.js';
import { requestAnnounceNow } from '../core/feeds/announce-now.js';
import { syncPresenceLiveRole } from '../core/presence-live-role.js';
import { linkedUserSql, linkInServer } from '../core/streamer-links.js';
import { noteAutoAdded } from '../core/auto-track-note.js';

// Track recently auto-registered streamers to avoid spamming DB lookups
const recentlyChecked = new Map(); // `${guildId}:${userId}` -> timestamp
const CHECK_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes

// Auto-track config cache per guild (5-min TTL)
const autoTrackConfigCache = new Map();
const CONFIG_CACHE_TTL = 5 * 60 * 1000;

/**
 * Get auto-track configs for a guild (cached).
 * @returns {Array} Config rows or empty array
 */
async function getAutoTrackConfigs(guildId) {
    const cached = autoTrackConfigCache.get(guildId);
    if (cached && Date.now() - cached.ts < CONFIG_CACHE_TTL) return cached.data;

    try {
        // SELECT *: the option columns of migration 517 (grant_streamer_role, track_youtube, track_kick) read as
        // today's behaviour until that migration has run (normalizeAutoTrackConfig fills them in).
        const [raw] = await pool.execute(
            'SELECT * FROM guild_streamer_auto_track WHERE guild_id = ? AND enabled = 1 ORDER BY auto_id',
            [guildId]
        );
        const rows = raw.map(normalizeAutoTrackConfig);
        autoTrackConfigCache.set(guildId, { data: rows, ts: Date.now() });
        return rows;
    } catch (error) {
        logger.error('[AutoTrack] Error fetching config', { error: error.message, guildId });
        return [];
    }
}

/**
 * Invalidate config cache for a guild (called from commands/dashboard on save).
 */
function invalidateAutoTrackConfigInProcess(guildId) {
    autoTrackConfigCache.delete(guildId);
}

/**
 * Scan a single guild for members currently streaming.
 * Called when auto-track is enabled/updated to catch already-live streamers.
 */
export async function scanGuildForActiveStreamers(client, guildId) {
    try {
        const guild = client.guilds.cache.get(guildId);
        if (!guild) return 0;

        const configs = await getAutoTrackConfigs(guildId);
        const wantYouTube = configs.some(c => c.track_youtube);
        let found = 0;
        for (const [, member] of guild.members.cache) {
            if (member.user.bot) continue;
            if (!isStreamingToTrack(member.presence, wantYouTube)) continue;

            await autoRegisterStreamer(null, member.presence, { asked: true });
            found++;
        }

        if (found > 0) {
            logger.info(`[AutoTrack] On-enable scan for guild ${guildId} found ${found} streaming member(s)`, { category: 'streams' });
        }
        // Kick has no Discord status: members who linked a Kick channel are swept instead (track_kick mappings only).
        await sweepLinkedKick(client, guildId, configs);
        return found;
    } catch (error) {
        logger.error('[AutoTrack] Error in guild scan:', { error: error.message, guildId, category: 'streams' });
        return 0;
    }
}

/**
 * Scan all guilds with auto-track configs for members currently streaming.
 * Catches streamers whose transition was missed (e.g. during bot restart).
 * Call this after the bot is ready and presences are cached.
 */
export async function scanForActiveStreamers(client) {
    try {
        const [rows] = await pool.execute(
            'SELECT DISTINCT guild_id FROM guild_streamer_auto_track WHERE enabled = 1'
        );
        if (!rows.length) return;

        let found = 0;
        for (const { guild_id: guildId } of rows) {
            const guild = client.guilds.cache.get(guildId);
            if (!guild) continue;

            const configs = await getAutoTrackConfigs(guildId);
            const wantYouTube = configs.some(c => c.track_youtube);
            for (const [, member] of guild.members.cache) {
                if (member.user.bot) continue;
                if (!isStreamingToTrack(member.presence, wantYouTube)) continue;

                // Simulate a presence update with no old presence (fresh detection)
                const fakeOldPresence = null;
                await autoRegisterStreamer(fakeOldPresence, member.presence);
                found++;
            }
            await sweepLinkedKick(client, guildId, configs);
        }

        if (found > 0) {
            logger.info(`[AutoTrack] Startup scan found ${found} streaming member(s) to check`, { category: 'streams' });
        }
    } catch (error) {
        logger.error('[AutoTrack] Error in startup scan:', { error: error.message, category: 'streams' });
    }
}

/** A Twitch streaming status (every mapping), or a YouTube one when a mapping of the server tracks YouTube. */
function isStreamingToTrack(presence, wantYouTube) {
    const activities = presence?.activities;
    if (activities?.some(a => a.type === ActivityType.Streaming && a.url?.includes('twitch.tv'))) return true;
    return Boolean(wantYouTube && streamingActivity(activities, 'youtube'));
}

const KICK_SWEEP_INTERVAL_MS = 6 * 3600_000;
const kickSweepTimers = new Map();   // bot user id -> { client, timer }

/** Stop the sweep timer of a bot (a custom bot being replaced or shut down). */
export function stopLinkedKickSweeps(botId) {
    const t = kickSweepTimers.get(String(botId));
    if (t) clearInterval(t.timer);
    kickSweepTimers.delete(String(botId));
}

/**
 * Re-run the linked-Kick sweep every six hours for this client's servers with a track_kick mapping, so a member who
 * links Kick later is picked up without anyone re-saving the mapping. Started from events/ready.js. One timer per bot
 * id: a new client for the same bot (a custom bot restarted in place) replaces the old timer, and a timer whose
 * client was destroyed stops itself.
 */
export function startLinkedKickSweeps(client) {
    const botId = client?.user?.id ? String(client.user.id) : null;
    if (!botId) return;
    const prev = kickSweepTimers.get(botId);
    if (prev?.client === client) return;
    if (prev) clearInterval(prev.timer);
    const timer = setInterval(async () => {
        if (kickSweepTimers.get(botId)?.client !== client) { clearInterval(timer); return; }
        if (!client.token) { stopLinkedKickSweeps(botId); return; }   // destroy() clears the token
        if (client.isReady && !client.isReady()) return;              // reconnecting: try next time
        try {
            const [rows] = await pool.execute('SELECT DISTINCT guild_id FROM guild_streamer_auto_track WHERE enabled = 1 AND track_kick = 1');
            for (const { guild_id: guildId } of rows) {
                if (!client.guilds.cache.has(guildId)) continue;
                await sweepLinkedKick(client, guildId, await getAutoTrackConfigs(guildId));
            }
        } catch (err) {
            // Before migration 517 the column does not exist: nothing to sweep.
            logger.debug(`[AutoTrack] Kick sweep skipped: ${err.message}`, { category: 'streams' });
        }
    }, KICK_SWEEP_INTERVAL_MS);
    timer.unref?.();
    kickSweepTimers.set(botId, { client, timer });
}

export default {
    name: Events.PresenceUpdate,
    async execute(oldPresence, newPresence) {
        try {
            if (!newPresence?.guild) return;
            if (!newPresence.user || newPresence.user.bot) return;

            if (newPresence.client.isDefaultBot && await shouldIgnoreGuild(newPresence.guild.id)) return;

            // ── Streaming role (guilds.presence_live_role_id): role only, nothing posted ──
            await syncPresenceLiveRole(newPresence);

            // ── Auto-register Twitch streamers by role ────────────────────
            await autoRegisterStreamer(oldPresence, newPresence);

            // Only log significant changes to database (not to channel - too spammy)
            const oldStatus = oldPresence?.status || 'offline';
            const newStatus = newPresence.status || 'offline';

            // Only log significant online/offline transitions (debug logger only, no DB write)
            if ((oldStatus === 'offline' && newStatus !== 'offline') ||
                (oldStatus !== 'offline' && newStatus === 'offline')) {

                logger.debug(`[Presence] ${newPresence.user.tag}: ${oldStatus} → ${newStatus}`, {
                    guildId: newPresence.guild.id,
                    userId: newPresence.user.id,
                    category: 'presence'
                });
            }
        } catch (error) {
            logger.error('[Presence] Error logging presence update:', { error: error.message });
        }
    }
};

/**
 * Auto-register a member who starts streaming: Twitch on every mapping, YouTube on mappings with track_youtube.
 */
// asked: staff saved a rule or pressed the button. The half-hour pause between looks is not for them: it also starts in a server
// without a rule, so the first rule somebody saved passed over everybody who had gone live in the half hour before it.
async function autoRegisterStreamer(oldPresence, newPresence, { asked = false } = {}) {
    await autoRegisterTwitch(oldPresence, newPresence, asked);
    await autoRegisterYouTubeStatus(oldPresence, newPresence, asked);
}

/**
 * YouTube: a Streaming status with a YouTube URL starts (core/auto-track-platforms.js does the rest).
 * Its own cooldown key, so a Twitch check never holds a YouTube one back.
 */
async function autoRegisterYouTubeStatus(oldPresence, newPresence, asked = false) {
    try {
        const now = streamingActivity(newPresence.activities, 'youtube');
        if (!now || streamingActivity(oldPresence?.activities, 'youtube')) return;
        const guildId = newPresence.guild.id;
        const userId = newPresence.user.id;
        const configs = await getAutoTrackConfigs(guildId);
        if (!configs.some(c => c.track_youtube)) return;
        if (newPresence.client?.isDefaultBot && await shouldIgnoreGuild(guildId)) return;

        const cacheKey = `${guildId}:${userId}:youtube`;
        const lastCheck = recentlyChecked.get(cacheKey);
        if (!asked && lastCheck && Date.now() - lastCheck < CHECK_COOLDOWN_MS) return;
        recentlyChecked.set(cacheKey, Date.now());

        const member = newPresence.member || await newPresence.guild.members.fetch(userId).catch(() => null);
        if (!member) return;
        await autoTrackYouTube({
            guild: newPresence.guild, member, configs, parsed: parseYouTubeStreamUrl(now.url), client: newPresence.client,
        });
    } catch (error) {
        logger.error('[AutoTrack] Error in YouTube auto-track:', { error: error.message, category: 'streams' });
    }
}

/**
 * Auto-register Twitch streamers when a member with a configured role starts streaming.
 * Acts as a fallback — skips members already tracked by self-promo, teams, or manual subs.
 */
async function autoRegisterTwitch(oldPresence, newPresence, asked = false) {
    try {
        // Check if the user just started a Twitch streaming activity
        const allStreamingActivities = newPresence.activities?.filter(a => a.type === ActivityType.Streaming);
        const oldStreaming = oldPresence?.activities?.find(a => a.type === ActivityType.Streaming && a.url?.includes('twitch.tv'));
        const newStreaming = newPresence.activities?.find(a => a.type === ActivityType.Streaming && a.url?.includes('twitch.tv'));

        // Debug: log when we see any streaming activity (even non-Twitch)
        if (allStreamingActivities?.length > 0 && !newStreaming) {
            logger.info(`[AutoTrack] User ${newPresence.user.tag} has streaming activity but no twitch.tv URL`, {
                guildId: newPresence.guild.id,
                activities: allStreamingActivities.map(a => ({ name: a.name, url: a.url, type: a.type })),
                category: 'streams'
            });
        }

        // Only act when streaming starts (not already streaming before)
        if (!newStreaming || oldStreaming) return;
        // Only an address on Twitch itself counts, not any text with "twitch.tv" in it (core/auto-track-rules.js).
        if (!isTwitchChannelUrl(newStreaming.url)) return;

        const guildId = newPresence.guild.id;
        const userId = newPresence.user.id;
        const cacheKey = `${guildId}:${userId}`;

        // Cooldown check
        const lastCheck = recentlyChecked.get(cacheKey);
        if (!asked && lastCheck && Date.now() - lastCheck < CHECK_COOLDOWN_MS) return;
        recentlyChecked.set(cacheKey, Date.now());

        // ── community_twitch_links auto-population ───────────────────────────
        // Independent of guild_streamer_auto_track. Whenever we see a member
        // streaming on Twitch, record their twitch_username ↔ discord_user_id
        // link so the Twitch role-sync engine (jobs/twitch-role-sync-scheduler.js)
        // can grant Discord roles to Twitch mods/VIPs even when the guild has
        // no auto-track config wired up.
        try {
            const twitchUrlEarly = newStreaming.url;
            const twitchUsernameEarly = twitchUrlEarly.replace(/https?:\/\/(www\.)?twitch\.tv\//i, '').split(/[/?#]/)[0].toLowerCase();
            if (twitchUsernameEarly && twitchUsernameEarly.length >= 2) {
                // Cheap path: look up twitch_user_id from streamers table by username
                let twitchUserId = null;
                const [existing] = await pool.execute(
                    'SELECT platform_user_id FROM streamers WHERE platform = ? AND LOWER(username) = ? LIMIT 1',
                    ['twitch', twitchUsernameEarly]
                );
                if (existing.length && existing[0].platform_user_id) {
                    twitchUserId = existing[0].platform_user_id;
                } else {
                    // Fallback: hit Twitch API once to resolve
                    try {
                        const twitchApi = await import('../utils/platforms/twitch.js');
                        const tu = await twitchApi.getTwitchUser(twitchUsernameEarly);
                        if (tu?.id) twitchUserId = tu.id;
                    } catch { /* swallow — link write is best-effort */ }
                }
                if (twitchUserId) {
                    // Identity only. Never write is_affiliate or affiliate_checked_at here:
                    // this path has no broadcaster_type, so is_affiliate stays at its
                    // DEFAULT 0 placeholder and affiliate_checked_at stays NULL, which is
                    // what tells checkAffiliateStatus the status is still unverified.
                    await pool.execute(
                        // 'presence': Discord showed this member streaming on this Twitch account (the Streaming status
                        // comes from the account they connected to Discord), so the link is Discord's word, not a
                        // guess (core/stream-xp/rules.js TRUSTED_LINK_SOURCES). A sign-in or admin link to the same
                        // account keeps its stronger label. link_source is assigned first: MySQL evaluates the list in
                        // order, so it still compares against the row's old twitch_user_id.
                        `INSERT INTO community_twitch_links (guild_id, discord_user_id, twitch_username, twitch_user_id, link_source, last_checked)
                         VALUES (?, ?, ?, ?, 'presence', NOW())
                         ON DUPLICATE KEY UPDATE link_source = IF(link_source IN ('oauth', 'admin') AND twitch_user_id = VALUES(twitch_user_id), link_source, 'presence'),
                            twitch_username = VALUES(twitch_username), twitch_user_id = VALUES(twitch_user_id), last_checked = NOW()`,
                        [guildId, userId, twitchUsernameEarly, twitchUserId]
                    );
                    logger.debug(`[Presence] community_twitch_links upserted: ${twitchUsernameEarly} ↔ ${userId} in guild ${guildId}`, { category: 'streams' });
                }
            }
        } catch (linkErr) {
            logger.debug(`[Presence] community_twitch_links write failed: ${linkErr.message}`, { category: 'streams' });
        }

        // Check if this guild has auto-track config (cached)
        const configs = await getAutoTrackConfigs(guildId);
        if (!configs.length) return;

        // Check if the member matches any config (NULL role_id = any member)
        const member = newPresence.member || await newPresence.guild.members.fetch(userId).catch(() => null);
        if (!member) return;

        const matchingConfig = configs.find(c => !c.role_id || member.roles.cache.has(c.role_id));
        if (!matchingConfig) return;

        // Level gate (min_level > 0): require the member to have reached the level
        // before they're auto-tracked. 0 = no gate (prior behavior).
        if (matchingConfig.min_level > 0) {
            const lm = newPresence.client?.levelingManager;
            let level = 0;
            if (lm?.getUserRank) {
                const rank = await lm.getUserRank(guildId, userId).catch(() => null);
                level = Number(rank?.level) || 0;
            }
            if (level < matchingConfig.min_level) {
                logger.debug(`[AutoTrack] Skipping ${userId} — level ${level} < required ${matchingConfig.min_level}`, { guildId, category: 'streams' });
                return;
            }
        }

        // The Twitch login is the first part of the address's path, on twitch.tv, www. or m. alike (core/auto-track-rules.js).
        const twitchUrl = newStreaming.url;
        const twitchUsername = twitchLoginFromUrl(twitchUrl);
        if (!twitchUsername) return;

        // The server's blocked streamers list (core/streamer-blocklist.js): never auto-track them.
        if (await findBlockedStreamer(guildId, { platform: 'twitch', username: twitchUsername })) {
            logger.debug(`[AutoTrack] Skipping ${twitchUsername}: on the blocked streamers list of guild ${guildId}`, { category: 'streams' });
            return;
        }

        // A member on the blocked streamers list by Discord account is never auto-tracked.
        if (await isDiscordUserBlocked(guildId, userId)) return;

        // ── Skip if already tracked (fallback deduplication) ──────────
        // Check by Discord user ID — skip if this user has ANY subscription in this guild. A mapping that also
        // tracks YouTube/Kick counts only Twitch and team subscriptions, so its own YouTube/Kick subscriptions
        // never block the member's Twitch (twitchSkipScope, core/auto-track-rules.js).
        const onlyTwitch = twitchSkipScope(matchingConfig) === 'twitch';
        const [subsByUser] = await pool.execute(
            `SELECT sub.subscription_id FROM subscriptions sub
             JOIN streamers s ON sub.streamer_id = s.streamer_id
             WHERE sub.guild_id = ? AND ${await linkedUserSql()} = ?${onlyTwitch ? " AND (s.platform = 'twitch' OR sub.team_subscription_id IS NOT NULL)" : ''}`,
            [guildId, userId]
        );
        if (subsByUser.length > 0) {
            logger.debug(`[AutoTrack] Skipping ${userId} — already has subscription in guild ${guildId} (by user ID)`, { category: 'streams' });
            return;
        }
        // Set up here by hand on another platform (e.g. their TikTok routed to a channel of staff's choice): their
        // Twitch in the mapping's channel would be a second announcement of the same person.
        if (await memberHasHandAddedSubscription(guildId, userId)) {
            logger.debug(`[AutoTrack] Skipping ${userId} — already has a subscription set up by hand in guild ${guildId}`, { category: 'streams' });
            return;
        }

        // Check by Twitch username — skip if this Twitch account is already subscribed
        const [subsByUsername] = await pool.execute(
            `SELECT sub.subscription_id FROM subscriptions sub
             JOIN streamers s ON sub.streamer_id = s.streamer_id
             WHERE sub.guild_id = ? AND s.platform = 'twitch' AND LOWER(s.username) = ?`,
            [guildId, twitchUsername]
        );
        if (subsByUsername.length > 0) {
            logger.debug(`[AutoTrack] Skipping ${twitchUsername} — already subscribed in guild ${guildId} (by username)`, { category: 'streams' });
            return;
        }

        // Check if streamer record already exists (globally)
        const [existingStreamer] = await pool.execute(
            'SELECT streamer_id FROM streamers WHERE platform = ? AND LOWER(username) = ?',
            ['twitch', twitchUsername]
        );

        let streamerId;

        if (existingStreamer.length > 0) {
            streamerId = existingStreamer[0].streamer_id;
        } else {
            // Validate with Twitch API before inserting
            let twitchApi;
            try {
                twitchApi = await import('../utils/platforms/twitch.js');
            } catch { return; }

            const twitchUser = await twitchApi.getTwitchUser(twitchUsername);
            if (!twitchUser) return;

            const [result] = await pool.execute(
                'INSERT INTO streamers (platform, platform_user_id, username, guild_id) VALUES (?, ?, ?, ?)',
                ['twitch', twitchUser.id, twitchUser.login || twitchUsername, guildId]
            );
            streamerId = result.insertId;

            logger.info(`[AutoTrack] Auto-registered Twitch streamer: ${twitchUser.login} (${userId})`, {
                guildId, userId, twitchUsername: twitchUser.login, category: 'streams'
            });
        }

        // Create subscription for this guild
        await pool.execute(
            // 'member': auto-track fires off a MEMBER's Discord presence, so membership is
            // precisely why this subscription exists and departure should retire it.
            "INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, live_role_id, delete_on_end, edit_on_end, tracking_origin) VALUES (?, ?, ?, ?, ?, ?, 'member')",
            [guildId, streamerId, matchingConfig.announcement_channel_id, matchingConfig.live_role_id || null,
             matchingConfig.delete_on_end ?? 1, matchingConfig.edit_on_end ?? 0]
        );
        // Whose stream it is, for this server only (core/streamer-links.js).
        await linkInServer({ guildId, streamerId, userId, source: 'seen' });
        // Nobody of the staff did this: it goes into the page's history and is marked on the list (core/auto-track-note.js).
        await noteAutoAdded({ guildId, streamerId, platform: 'twitch', name: twitchUsername });

        logger.info(`[AutoTrack] Auto-subscribed guild ${guildId} to streamer ${twitchUsername} -> #${matchingConfig.announcement_channel_id}`, {
            guildId, streamerId, twitchUsername, category: 'streams'
        });

        // The member is streaming right now, and a go-live push that arrived before this subscription existed has
        // already posted everywhere else without this server: have it checked now, not on the scheduler's next pass of
        // this server's bot, up to 3 min later (core/feeds/announce-now.js; incident 2026-11-29, moonfern369 in one server).
        requestAnnounceNow(streamerId, [guildId]);

        // Give the server's "Streamer" role (findStreamerRole: a role named "Streamer", never a divider), unless the
        // mapping turned that off (grant_streamer_role = 0, migration 517). Never throws.
        await grantStreamerRoleIfEnabled(newPresence.guild, member, matchingConfig, 'Twitch');

        // Cross-PLATFORM sync: pull in this user's other linked platforms
        // (kick/youtube/tiktok/…) to the same channel so all platforms ride along.
        try {
            const synced = await syncLinkedPlatforms(newPresence.guild, userId, matchingConfig.announcement_channel_id, {
                liveRoleId: matchingConfig.live_role_id,
                deleteOnEnd: matchingConfig.delete_on_end,
                editOnEnd: matchingConfig.edit_on_end,
            });
            if (synced.length) {
                logger.info(`[AutoTrack] Cross-platform synced ${synced.length} extra platform(s) for ${userId}`, {
                    guildId, platforms: synced.map(s => s.platform), category: 'streams'
                });
                for (const s of synced) await noteAutoAdded({ guildId, platform: s.platform, platformUserId: s.platformUserId, name: s.username, how: 'linked' });
            }
        } catch (syncErr) {
            logger.warn(`[AutoTrack] Cross-platform sync failed: ${syncErr.message}`, { guildId, userId, category: 'streams' });
        }

        // Cross-pollinate to other servers where this user is a member
        const crossAdded = await crossPollinateStreamer(streamerId, userId, guildId);
        if (crossAdded.length > 0) {
            logger.info(`[AutoTrack] Cross-pollinated streamer ${twitchUsername} to ${crossAdded.length} additional guild(s)`, {
                guildId, streamerId, twitchUsername, additionalGuilds: crossAdded.map(g => g.guildId), category: 'streams'
            });
            requestAnnounceNow(streamerId, crossAdded.map(g => g.guildId));   // same reason, the servers it was added to
        }
    } catch (error) {
        logger.error('[AutoTrack] Error in auto-register streamer:', { error: error.message, category: 'streams' });
    }
}

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidateAutoTrackConfig(...args) { const r = invalidateAutoTrackConfigInProcess(...args); publishInvalidate('events/presenceUpdate.js#invalidateAutoTrackConfig', args); return r; }
registerInvalidator('events/presenceUpdate.js#invalidateAutoTrackConfig', invalidateAutoTrackConfigInProcess);

/*
 * "Who of this server is streaming right now?", asked after an auto-track rule was saved. Only the process that holds the
 * server's bot session sees what members are doing; the dashboard's copy of a server has no activities. So the request
 * runs here when this process owns the server, and goes over the cache bus to the one that does otherwise.
 */
const SCAN = 'events/presenceUpdate.js#scanGuildForActiveStreamers';
export function createScanRequests({
    localClient = (guildId) => (isDashboardProcess() ? null : global.botManager?.getLocalClientForGuild?.(guildId) || null),
    scan = scanGuildForActiveStreamers, publish = publishInvalidate,
} = {}) {
    const here = (guildId) => {
        const client = localClient(String(guildId));
        if (client) Promise.resolve(scan(client, String(guildId))).catch(() => {});
        return !!client;
    };
    return { here, request: (guildId) => { if (!here(guildId)) publish(SCAN, [String(guildId)]); } };
}
const scans = createScanRequests();
export const requestAutoTrackScan = scans.request;
registerInvalidator(SCAN, scans.here);
