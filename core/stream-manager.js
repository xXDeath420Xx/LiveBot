import pool from '../utils/db.js';
import * as twitchApi from '../utils/platforms/twitch.js';
import * as kickApi from '../utils/platforms/kick.js';
import * as youtubeApi from '../utils/platforms/youtube.js';
import * as tiktokApi from '../utils/platforms/tiktok.js';
import logger from '../utils/logger.js';
import { updateAnnouncement, deleteAnnouncement, editAnnouncementStreamEnded } from '../utils/announcer.js';
import { getEndedStreamVod } from './stream-end-vod.js';
import { reportRoleAssignmentFailure } from './role-hierarchy-notifier.js';
import platformCache from '../utils/platformCache.js';
import { resolveRoutedChannel } from './live-channel-routing.js';
import { resolveStyle as resolveRenderStyle } from './stream-render-style.js';
import { recordObservation, closeStaleSessions, broadcastOpen, broadcastPeak } from './stream-session-recorder.js';
import { recordLiveRoleGrant, forgetLiveRoleGrant, takeBackLiveRole, cleanupLeftoverLiveRoles } from './live-role-grants.js';
import { attachGoLiveFilters, goLivePasses } from './stream-alert-filters.js';
import { dropBlockedSubscriptions, blockedLiveRows } from './streamer-blocklist.js';
import { loadAutoTrackPings, applyAutoTrackPings } from './auto-track-ping.js';
import { subscriptionsByOwner, onlyGuilds } from './feeds/fanout.js';
import { recordGoLive, noteLiveDetected, liveDetection, goLivePosted, isLateRepost, goLiveCatchUp, toMs, COOLDOWN_NOTE, CATCHUP_NOTE } from './feeds/latency-ledger.js';
import { createReannounceCooldowns, RESTART_BYPASS_WINDOW_MS } from './feeds/reannounce-cooldown.js';
import { linkedUserSql, adoptOldLinks, refreshSignIns } from './streamer-links.js';
import { isForeignChannel } from './feed-target.js';
import { channelIn } from '../utils/guild-channel.js';
import { channelUrl } from '../utils/channel-url.js';
import { isTestPost } from './post-previews/test-mark.js';
import { PAUSED_PLATFORMS } from './paused-platforms.js';


// Platform backoff tracking for rate limit handling
const platformBackoff = new Map();
const BACKOFF_INITIAL_MS = 60000; // 1 minute initial backoff
const BACKOFF_MAX_MS = 900000; // 15 minutes max backoff
const BACKOFF_RESET_AFTER_MS = 300000; // Reset backoff after 5 minutes of success

/**
 * Check if a platform is currently in backoff period
 * @param {string} platform - Platform name
 * @returns {boolean} True if platform should be skipped
 */
function isPlatformInBackoff(platform) {
    const state = platformBackoff.get(platform);
    if (!state) return false;

    const now = Date.now();
    if (now < state.backoffUntil) {
        logger.warn(`[Stream Manager] Skipping ${platform} - in backoff until ${new Date(state.backoffUntil).toISOString()}`, {
            category: 'streams',
            platform,
            remainingMs: state.backoffUntil - now
        });
        return true;
    }
    return false;
}

/**
 * Record a platform API failure and apply exponential backoff
 * @param {string} platform - Platform name
 * @param {Error} error - The error that occurred
 */
function recordPlatformFailure(platform, error) {
    const state = platformBackoff.get(platform) || {
        consecutiveFailures: 0,
        currentBackoffMs: BACKOFF_INITIAL_MS,
        backoffUntil: 0,
        lastSuccess: 0
    };

    state.consecutiveFailures++;
    state.currentBackoffMs = Math.min(state.currentBackoffMs * 2, BACKOFF_MAX_MS);
    state.backoffUntil = Date.now() + state.currentBackoffMs;

    platformBackoff.set(platform, state);

    logger.warn(`[Stream Manager] Platform ${platform} failure #${state.consecutiveFailures}, backoff for ${state.currentBackoffMs}ms`, {
        category: 'streams',
        platform,
        error: error.message,
        backoffMs: state.currentBackoffMs,
        backoffUntil: new Date(state.backoffUntil).toISOString()
    });
}

/**
 * Record a platform API success and reset backoff if needed
 * @param {string} platform - Platform name
 */
function recordPlatformSuccess(platform) {
    const state = platformBackoff.get(platform);
    if (!state) return;

    const now = Date.now();

    // Reset backoff after sustained success
    if (now - state.lastSuccess > BACKOFF_RESET_AFTER_MS) {
        state.consecutiveFailures = 0;
        state.currentBackoffMs = BACKOFF_INITIAL_MS;
    }

    state.lastSuccess = now;
    state.backoffUntil = 0;
    platformBackoff.set(platform, state);
}

// In-memory state tracking for live announcements
const liveAnnouncements = new Map();

// Re-announcement cooldown: after an announcement is cleaned up (edited/deleted),
// don't post a new one for the same streamer/guild/channel for this many minutes.
// Prevents duplicates from Twitch API hiccups causing false offline→online cycles.
// A NEW broadcast (different started_at) after the offline cleanup removed the post is posted at once, the first
// time; further flaps wait out the cooldown (core/feeds/reannounce-cooldown.js, GoLiveSlow 2026-11-23).
const reAnnounceCooldowns = createReannounceCooldowns(); // key: announcementKey
// Servers whose saved channel belongs to another server: logged once each.
const foreignChannelLogged = new Set();
// Streams already announced once in a channel whose post went missing: logged once each (see isLateRepost).
const lateRepostLogged = new Set();
// Broadcasts a subscription's category / title filter held back (announcementKey -> { startedAt, since }). When the
// stream later matches and is posted, that post is a catch-up (note 'catchup', reason 'filter'): its stream start -> post
// time is how long the filter waited, not pipeline latency, so GoLiveSlow leaves it out (2026-11-29). Only a hold of at
// least FILTER_HOLD_MIN_MS counts: a stream whose first details had no category yet is matched a cycle later, and that
// post's time is still ours.
const filterHeldStarts = new Map();
const FILTER_HOLD_MIN_MS = 2 * 60_000;

// Note: Cycle counting moved to stream-check-scheduler.js to count per-cron-cycle, not per-bot-call

// Grace period for offline detection (require N consecutive offline checks before deleting)
// Twitch/Kick APIs can flicker "offline" for 5+ minutes during hiccups.
// 6 checks × 1-min cron = 6 minutes before we believe a stream is truly offline.
const OFFLINE_GRACE_PERIOD = 6;

// A post that is up is redrawn this often: title, game, preview, viewers, peak and time live. One job for all posts (LIVE-33,
// 2026-12-29): two others used to edit the same ones, and the line with the viewers was missing on posts in the streamer's name.
const POST_REFRESH_MS = 5 * 60_000;

// Live roles wait like the posts: taken after OFFLINE_GRACE_PERIOD offline answers in a row, counted once per check of
// everybody ("guild:member:role" -> count). One failed answer used to take a role from somebody who was live (LIVE-6).
const offlineForRole = new Map();

// Age-based failsafe for announcements that got stuck (cleanup failed, bot crashed, etc.)
// Only applies to announcements that have accumulated offline checks — NOT live streams.
const MAX_ANNOUNCEMENT_AGE_MINUTES = 30; // 30 minutes with offline checks = definitely offline

// Hard ceiling for a single streamer's live check. The YouTube module drives a
// headless browser (page.goto, 45s each, sometimes twice) and can occasionally
// hang past its own timeouts; without this guard one stuck check freezes the whole
// serial cycle and every streamer after it never gets checked. 90s comfortably
// covers a legitimate two-goto YouTube check while still bounding a true hang.
const PER_STREAMER_TIMEOUT_MS = 90_000;

// Platform API modules mapping
const platformModules = {
    twitch: twitchApi,
    kick: kickApi,
    youtube: youtubeApi,
    tiktok: tiktokApi,
};

// Tracks platforms we've already warned about as unsupported. Without this,
// a bad row like platform='twitter' produces an ERROR every check cycle —
// 29 per hour in the wild — and drowns out real errors.
const _unsupportedPlatformsWarned = new Set();

// Load active announcements from database on startup
async function loadAnnouncementsFromDatabase() {
    let connection;
    try {
        connection = await pool.getConnection();
        const [rows] = await connection.query('SELECT * FROM live_announcements');

        for (const row of rows) {
            // Reserved by a run that stopped before its post went out. The clean-up frees the slot in the database after five minutes; a copy
            // of it in memory nobody would free, and that channel would get no post of this streamer until the next start.
            if (row.message_id === 'PENDING') continue;
            const key = `${row.guild_id}-${row.platform}-${row.username}-${row.channel_id}`;
            liveAnnouncements.set(key, {
                messageId: row.message_id,
                pingMessageId: row.ping_message_id || null,
                streamerId: row.streamer_id,
                platform: row.platform,
                username: row.username,
                discordUserId: row.discord_user_id,
                deleteOnEnd: row.delete_on_end || false,
                editOnEnd: row.edit_on_end || false,
                offlineCheckCount: row.offline_check_count || 0, // Load persisted counter from database
                createdAt: row.created_at, // Track creation time for age-based cleanup
                startedAt: row.stream_started_at || null, // The broadcast this post is for (re-announce restart check)
                renderStyle: row.render_style ?? null // Which look it was drawn with — see needsRestyle()
            });
        }

        logger.info(`Loaded ${rows.length} active announcements from database`, { category: "streams" });
    } catch (error) {
        // If table doesn't exist yet, just log a warning
        if (error.code === 'ER_NO_SUCH_TABLE') {
            logger.warn('live_announcements table does not exist yet. Run migration to create it.', { category: "streams" });
        } else {
            logger.error('Failed to load announcements from database:', { error, category: "streams" });
        }
    } finally {
        if (connection) connection.release();
    }
}

// A post whose stream is over and that Discord does not let us edit or delete (its webhook was deleted, a permission is gone) is tried again
// at the next checks and then left as it is, with one line in the log, until the bot starts again. Discord being away counts less than a no.
const END_TRIES = 30, END_TRIES_OUTAGE = 24 * 60;
const endTries = new Map();   // message id -> { refused, outage }: tries that failed
const isGivenUp = (messageId) => { const t = endTries.get(String(messageId)); return !!t && (t.refused >= END_TRIES || t.outage >= END_TRIES_OUTAGE); };

/** A live_announcements row as endPost() takes it. */
const postOf = (a) => ({ guildId: a.guild_id, channelId: a.channel_id, messageId: a.message_id, pingMessageId: a.ping_message_id, username: a.username, platform: a.platform, startedAt: a.stream_started_at });

/**
 * End one post the way its server wants it: marked as ended (edit) or deleted, and its ping deleted with it.
 * @param {{ guildId: string, channelId: string, messageId: string, pingMessageId?: string|null, username: string, platform: string, startedAt?: any }} post
 * @returns {Promise<'done'|'again'|'given up'>} again: the next check tries it once more, so its record has to stay
 */
async function endPost(client, { guildId, channelId, messageId, pingMessageId = null, username, platform, startedAt = null }, { edit }) {
    if (isGivenUp(messageId)) return 'given up';
    let problem = { why: 'no answer', refused: false };
    const failed = (x) => { problem = x; };
    // The replay to link: Twitch VOD, YouTube replay, Kick videos page (never throws)
    const ended = edit
        ? await editAnnouncementStreamEnded(client, guildId, channelId, messageId, username, platform, await getEndedStreamVod(platform, username, { startedAt }), failed)
        : await deleteAnnouncement(client, guildId, channelId, messageId, failed);
    if (ended) endTries.delete(String(messageId));
    else {
        const tries = endTries.get(String(messageId)) || { refused: 0, outage: 0 };
        tries[problem.refused ? 'refused' : 'outage']++;
        if (endTries.size > 5000) endTries.clear();
        endTries.set(String(messageId), tries);
        logger.debug(`[Stream Manager] Post ${messageId} could not be ${edit ? 'marked as ended' : 'deleted'}: ${problem.why}`, { category: 'streams', guildId, channelId });
        if (!isGivenUp(messageId)) return 'again';
        logger.warn(`[Stream Manager] The post of ${username}'s stream could not be ${edit ? 'marked as ended' : 'deleted'} and stays as it is: ${problem.why}`, { category: 'streams', guildId, channelId, messageId });
    }
    deletePings(client, guildId, channelId, pingMessageId);
    return ended ? 'done' : 'given up';
}

/** The ping of a post goes with it. There can be several messages: their ids, separated by commas (utils/announcer.js sendPings). */
function deletePings(client, guildId, channelId, ids) {
    for (const id of String(ids || '').split(',').filter(Boolean)) deleteAnnouncement(client, guildId, channelId, id).catch(() => {});
}

/** The user and application ids of all our bots. */
function ourIds(client) {
    const bots = [client, ...(global.botManager?.allClientValues?.() || [])];
    return new Set(bots.flatMap(b => [b?.user?.id, b?.application?.id]).filter(Boolean));
}

/**
 * Did one of our bots write this message, itself or through a webhook it made? Discord names the application behind such a webhook.
 * Another alert bot writes "is LIVE on" too, and its posts are none of our business (LIVE-43, 2026-12-29).
 */
function isOwnPost(message, ids) {
    return ids.has(message.webhookId ? message.applicationId : message.author?.id);
}

// End the posts of people a server does not follow any more: removed, paused (they left, staff took them off, a level rule) or
// blocked. Runs before every check, so such a post is gone within a minute. Returns how many there were.
async function cleanupOrphanedAnnouncements(client) {
    try {
        // Find announcements that have no matching subscription (one that is paused does not count: the check skips it, so
        // nothing else would end its post)
        const [noSubscription] = await pool.query(`
            SELECT la.*
            FROM live_announcements la
            LEFT JOIN subscriptions s ON la.streamer_id = s.streamer_id AND la.guild_id = s.guild_id AND s.paused = 0
            WHERE s.subscription_id IS NULL AND la.message_id <> 'PENDING'
        `);

        // ...and posts of a streamer blocked since the post went up, in that server or network-wide
        // (core/streamer-blocklist.js). The check skips blocked subscriptions, so nothing else would end them.
        const [posted] = await pool.query(`
            SELECT la.*, st.platform_user_id
            FROM live_announcements la
            LEFT JOIN streamers st ON st.streamer_id = la.streamer_id
            WHERE la.message_id IS NOT NULL AND la.message_id <> 'PENDING'
        `);
        const blocked = await blockedLiveRows(posted);
        const listed = new Set(noSubscription.map(a => a.id));
        const orphaned = [...noSubscription, ...blocked.filter(a => !listed.has(a.id))];
        if (!orphaned.length) return 0;

        logger.debug(`Found ${orphaned.length} orphaned announcements to clean up (${blocked.length} of blocked streamers)`, { category: "streams" });

        let ended = 0;
        for (const announcement of orphaned) {
            try {
                // Delete the Discord message (use correct bot client for multi-bot guilds)
                const guildClient = (global.botManager ? global.botManager.getClientForGuild(announcement.guild_id) : null) || client;
                if (await endPost(guildClient, postOf(announcement), { edit: false }) === 'again') continue;
                ended++;

                // Remove from in-memory tracking
                const key = `${announcement.guild_id}-${announcement.platform}-${announcement.username}-${announcement.channel_id}`;
                liveAnnouncements.delete(key);

                // Delete from database
                await pool.query(
                    'DELETE FROM live_announcements WHERE id = ?',
                    [announcement.id]
                );

                logger.info(`Cleaned up orphaned announcement for ${announcement.username} in guild ${announcement.guild_id}`, {
                    category: "streams",
                    streamerId: announcement.streamer_id,
                    messageId: announcement.message_id
                });
            } catch (error) {
                logger.error(`Failed to clean up orphaned announcement ${announcement.id}:`, {
                    error,
                    category: "streams"
                });
            }
        }

        if (ended) logger.info(`Orphaned announcement cleanup complete. Removed ${ended} announcements.`, { category: "streams" });
        return ended;
    } catch (error) {
        if (error.code !== 'ER_NO_SUCH_TABLE') {
            logger.error('Failed to clean up orphaned announcements:', { error, category: "streams" });
        }
        return 0;
    }
}

// Clean up untracked Discord messages (messages in channel but not in database)
// When deep=true (startup), scans full channel history instead of just recent pages
async function cleanupUntrackedDiscordMessages(client, { deep = false } = {}) {
    let connection;
    try {
        connection = await pool.getConnection();

        // Get all announcement channels with guild_id (separate queries to avoid collation conflicts)
        const [gChannels] = await connection.query('SELECT DISTINCT announcement_channel_id, guild_id FROM guilds WHERE announcement_channel_id IS NOT NULL');
        const [gcChannels] = await connection.query('SELECT DISTINCT announcement_channel_id, guild_id FROM guild_config WHERE announcement_channel_id IS NOT NULL');
        const [tChannels] = await connection.query('SELECT DISTINCT announcement_channel_id, guild_id FROM twitch_teams WHERE announcement_channel_id IS NOT NULL');
        const [sChannels] = await connection.query('SELECT DISTINCT announcement_channel_id, guild_id FROM subscriptions WHERE announcement_channel_id IS NOT NULL');
        // Include cross-network notification target channels (unified community channels)
        const [cnChannels] = await connection.query('SELECT DISTINCT target_channel_id AS announcement_channel_id, target_guild_id AS guild_id FROM cross_network_notifications WHERE enabled = 1').catch(() => [[]]);

        // Deduplicate in JS
        const channelSet = new Set();
        const channels = [];
        for (const row of [...gChannels, ...gcChannels, ...tChannels, ...sChannels, ...cnChannels]) {
            const key = `${row.guild_id}:${row.announcement_channel_id}`;
            if (!channelSet.has(key)) {
                channelSet.add(key);
                channels.push(row);
            }
        }

        // Build per-guild edit_on_end majority map (determines cleanup behavior)
        const [subSettings] = await connection.query(`
            SELECT guild_id,
                   SUM(edit_on_end = 1) AS edit_count,
                   COUNT(*) AS total
            FROM subscriptions
            GROUP BY guild_id
        `);
        const guildEditOnEnd = {};
        for (const row of subSettings) {
            guildEditOnEnd[row.guild_id] = Number(row.edit_count) > Number(row.total) / 2;
        }

        // Whose posts stay up after the stream, because their server chose neither "deleted" nor "marked as ended". Nothing tracks those any
        // more, and nothing is wrong with them.
        const [keeping] = await connection.query(`SELECT sub.guild_id, s.platform, s.username FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
            WHERE sub.delete_on_end = 0 AND sub.edit_on_end = 0`);
        const keeps = new Set(keeping.map((k) => `${k.guild_id}:${k.platform}:${k.username}`.toLowerCase()));

        const ours = ourIds(client);

        logger.info(`Checking ${channels.length} announcement channels for untracked messages (${deep ? 'deep scan' : 'normal'})`, { category: "streams" });

        let totalDeleted = 0;
        let totalEdited = 0;

        for (const { announcement_channel_id, guild_id } of channels) {
            try {
                // Use the correct bot client for this guild (custom bots can't be reached by the default client)
                const guildClient = (guild_id && global.botManager)
                    ? (global.botManager.getClientForGuild(guild_id) || client)
                    : client;

                const channel = await channelIn(guildClient, guild_id, announcement_channel_id);
                if (!channel || !channel.isTextBased()) continue;

                // Fetch messages: deep mode scans full history (startup), normal mode scans 3 pages
                const maxPages = deep ? 50 : 3; // deep: up to 5000 messages, normal: up to 300
                const allMessages = new Map();
                let lastId = null;
                for (let page = 0; page < maxPages; page++) {
                    const fetchOptions = { limit: 100 };
                    if (lastId) fetchOptions.before = lastId;
                    const batch = await channel.messages.fetch(fetchOptions);
                    if (batch.size === 0) break;
                    for (const [id, msg] of batch) allMessages.set(id, msg);
                    lastId = batch.last()?.id;
                    if (batch.size < 100) break; // No more messages in channel
                }

                for (const [messageId, message] of allMessages) {
                    if (!isOwnPost(message, ours) || isTestPost(message)) continue;
                    // Sent this very moment, by a go-live push that runs beside this: its record may not be written yet.
                    if (Date.now() - message.createdTimestamp < 2 * 60_000) continue;

                    const authorName = message.embeds?.[0]?.author?.name || '';

                    // Skip "was LIVE on" (stream-ended messages are intentional)
                    if (authorName.includes('was LIVE on')) continue;

                    // Only target LIVE announcement embeds ("is LIVE on")
                    // Skip non-stream messages (pinned info, welcome messages, etc.)
                    if (!authorName.includes('is LIVE on')) continue;
                    if (isGivenUp(messageId)) continue;

                    // Check if this message is tracked in either announcement system
                    const [tracked] = await connection.query(
                        'SELECT id FROM live_announcements WHERE message_id = ?',
                        [messageId]
                    );
                    const [crossTracked] = await connection.query(
                        'SELECT id FROM cross_network_messages WHERE message_id = ?',
                        [messageId]
                    ).catch(() => [[]]);

                    // If not tracked in either system, it's orphaned — handle per guild's edit_on_end setting
                    if (tracked.length === 0 && crossTracked.length === 0) {
                        try {
                            const match = authorName.match(/^(.+?) is LIVE on (\w+)/);
                            const username = match?.[1] || 'Unknown';
                            const platform = (match?.[2] || 'unknown').toLowerCase();
                            if (keeps.has(`${guild_id || channel.guildId}:${platform}:${username}`.toLowerCase())) continue;
                            const edit = !!guildEditOnEnd[guild_id];   // marked as ended instead of deleted
                            if (await endPost(guildClient, { guildId: guild_id, channelId: announcement_channel_id, messageId, username, platform }, { edit }) === 'done') {
                                if (edit) totalEdited++; else totalDeleted++;
                                logger.info(`${edit ? 'Marked as ended' : 'Deleted'}: untracked ${message.webhookId ? 'webhook' : 'bot-direct'} message in channel ${announcement_channel_id}`, {
                                    category: "streams", messageId, username, platform,
                                    channelId: announcement_channel_id, guildId: guild_id
                                });
                            }
                        } catch (cleanupError) {
                            logger.warn(`Failed to clean up untracked message ${messageId}:`, {
                                error: cleanupError.message,
                                category: "streams"
                            });
                        }
                    }
                }
            } catch (channelError) {
                logger.warn(`Failed to check channel ${announcement_channel_id}:`, {
                    error: channelError.message,
                    category: "streams"
                });
            }
        }

        logger.info(`Untracked message cleanup complete. Deleted ${totalDeleted}, edited ${totalEdited} untracked Discord messages.`, { category: "streams" });
    } catch (error) {
        logger.error('Failed to clean up untracked Discord messages:', { error, category: "streams" });
    } finally {
        if (connection) connection.release();
    }
}

// A post no check reaches any more (its server chose another channel mid-stream, the platform stopped answering) is over once
// nobody has seen that streamer live for a day. Never by the post's own age: some streams run for days (LIVE-3, 2026-12-29).
const NOT_SEEN_LIVE_SQL = `la.created_at < DATE_SUB(NOW(), INTERVAL 1 DAY) AND NOT EXISTS (
                  SELECT 1 FROM stream_uptime u
                  WHERE u.streamer_id = la.streamer_id AND u.last_seen_at > DATE_SUB(NOW(), INTERVAL 1 DAY))`;

// Clean up stale announcements (failsafe for persistent announcements). firstPass: right after a start nobody has been checked
// yet, and the bot may have been off for long, so "not seen live" says nothing then.
async function cleanupStaleAnnouncementsByAge(client, { firstPass = false } = {}) {
    let connection;
    try {
        connection = await pool.getConnection();

        // Clean up stuck PENDING slots (reserved but never posted — e.g. posting failed)
        // 5-minute timeout: if PENDING for 5+ minutes, the posting cycle clearly failed
        await connection.query(
            `DELETE FROM live_announcements WHERE message_id = 'PENDING' AND created_at < DATE_SUB(NOW(), INTERVAL 5 MINUTE)`
        );

        // Find announcements that have accumulated offline checks and are old enough
        // This catches announcements where the normal cleanup path failed (DB error, crash, etc.)
        // We do NOT force-remove by age alone — that kills genuinely long-running streams.
        const [staleAnnouncements] = await connection.query(`
            SELECT la.*
            FROM live_announcements la
            WHERE la.message_id != 'PENDING'
              AND ((la.created_at < DATE_SUB(NOW(), INTERVAL ? MINUTE) AND la.offline_check_count >= ?)
                ${firstPass ? '' : `OR (${NOT_SEEN_LIVE_SQL})`})
        `, [MAX_ANNOUNCEMENT_AGE_MINUTES, OFFLINE_GRACE_PERIOD]);

        if (staleAnnouncements.length === 0) {
            logger.info('[Age-based Cleanup] No stale announcements found', { category: 'streams' });
            return;
        }

        logger.warn(`[Age-based Cleanup] Found ${staleAnnouncements.length} stuck announcements - forcing cleanup`, {
            category: 'streams',
            count: staleAnnouncements.length,
            threshold: `${MAX_ANNOUNCEMENT_AGE_MINUTES}min + ${OFFLINE_GRACE_PERIOD} offline checks`
        });

        let deletedCount = 0;
        for (const announcement of staleAnnouncements) {
            try {
                const ageMinutes = Math.floor((Date.now() - new Date(announcement.created_at).getTime()) / 1000 / 60);

                // Delete or edit the Discord message (use correct bot client for multi-bot guilds)
                const guildClient = global.botManager ? global.botManager.getClientForGuild(announcement.guild_id) : client;

                // Marked as ended, deleted, or (neither chosen) kept: then only its ping goes.
                const touch = !!announcement.edit_on_end || announcement.delete_on_end !== 0;
                const result = touch ? await endPost(guildClient || client, postOf(announcement), { edit: !!announcement.edit_on_end }) : 'kept';
                if (result === 'again') continue;
                if (result === 'kept') deletePings(guildClient || client, announcement.guild_id, announcement.channel_id, announcement.ping_message_id);

                // Remove from in-memory tracking and set cooldown
                const key = `${announcement.guild_id}-${announcement.platform}-${announcement.username}-${announcement.channel_id}`;
                liveAnnouncements.delete(key);
                reAnnounceCooldowns.start(key, {
                    kind: result === 'done' ? 'removed' : 'kept',
                    startedAt: announcement.stream_started_at || null,
                });

                // Delete from database
                await connection.query(
                    'DELETE FROM live_announcements WHERE id = ?',
                    [announcement.id]
                );

                deletedCount++;
                logger.warn(`[Age-based Cleanup] Deleted stale announcement for ${announcement.username} (age: ${ageMinutes} minutes, offline checks: ${announcement.offline_check_count || 0})`, {
                    category: 'streams',
                    streamer: announcement.username,
                    platform: announcement.platform,
                    guildId: announcement.guild_id,
                    ageMinutes,
                    offlineCheckCount: announcement.offline_check_count || 0,
                    messageId: announcement.message_id
                });
            } catch (error) {
                logger.error(`[Age-based Cleanup] Failed to delete stale announcement ${announcement.id}:`, {
                    error: error.message,
                    category: 'streams',
                    announcement
                });
            }
        }

        logger.warn(`[Age-based Cleanup] Complete. Deleted ${deletedCount}/${staleAnnouncements.length} stale announcements.`, {
            category: 'streams',
            deletedCount,
            totalStale: staleAnnouncements.length
        });
    } catch (error) {
        if (error.code !== 'ER_NO_SUCH_TABLE') {
            logger.error('[Age-based Cleanup] Failed to clean up stale announcements:', { error, category: 'streams' });
        }
    } finally {
        if (connection) connection.release();
    }
}

// Reserve announcement slot in database to prevent race conditions
async function reserveAnnouncementSlot(guildId, platform, username, channelId, streamerId, discordUserId, deleteOnEnd = true, editOnEnd = false, activeChannelIds = [channelId]) {
    let connection;
    try {
        connection = await pool.getConnection();

        // Clean up stale records for this streamer in a channel it no longer announces to
        // (subscription channel changed). A streamer can legitimately announce in SEVERAL
        // channels of one guild (e.g. two Twitch teams), so every channel targeted this
        // cycle is live, not stale — otherwise each post deletes the other, every cycle.
        const keep = [...new Set([channelId, ...activeChannelIds])];
        const [staleRows] = await connection.query(
            `SELECT id, channel_id, message_id, delete_on_end, ping_message_id FROM live_announcements
             WHERE guild_id = ? AND platform = ? AND username = ? AND channel_id NOT IN (?)`,
            [guildId, platform, username, keep]
        );
        if (staleRows.length > 0) {
            for (const stale of staleRows) {
                // Try to delete the old Discord message if delete_on_end is enabled
                if (stale.delete_on_end && stale.message_id !== 'PENDING') {
                    try {
                        const guildClient = global.botManager?.getClientForGuild(guildId);
                        if (guildClient) {
                            const oldChannel = await channelIn(guildClient, guildId, stale.channel_id);
                            if (oldChannel) {
                                await oldChannel.messages.delete(stale.message_id).catch(() => {});
                            }
                        }
                    } catch (e) {
                        // Best-effort cleanup of old Discord message
                    }
                }
                const pingClient = stale.ping_message_id && global.botManager?.getClientForGuild(guildId);
                if (pingClient) deletePings(pingClient, guildId, stale.channel_id, stale.ping_message_id);
                // Remove stale DB record and in-memory cache entry
                await connection.query('DELETE FROM live_announcements WHERE id = ?', [stale.id]);
                const staleKey = `${guildId}-${platform}-${username}-${stale.channel_id}`;
                liveAnnouncements.delete(staleKey);
                logger.warn(`[reserveAnnouncementSlot] Cleaned up stale announcement for ${username} in old channel ${stale.channel_id} (subscription moved to ${channelId})`, {
                    category: "streams", guildId, oldChannel: stale.channel_id, newChannel: channelId
                });
            }
        }

        // Try to insert a placeholder row with a temporary message_id
        // If another instance already created it, this will fail due to UNIQUE constraint
        const result = await connection.query(
            `INSERT INTO live_announcements (guild_id, platform, username, channel_id, message_id, streamer_id, discord_user_id, stream_started_at, offline_check_count, delete_on_end, edit_on_end)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
            [guildId, platform, username, channelId, 'PENDING', streamerId, discordUserId, new Date(), deleteOnEnd ? 1 : 0, editOnEnd ? 1 : 0]
        );

        // If we get here, we successfully reserved the slot
        logger.info(`[reserveAnnouncementSlot] Reserved slot for ${username} on ${platform}`, {
            category: "streams",
            guildId,
            channelId
        });
        return true;
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            // Another instance already reserved this slot
            logger.info(`[reserveAnnouncementSlot] Slot already reserved for ${username} on ${platform}`, {
                category: "streams",
                guildId,
                channelId
            });
            return false;
        } else if (error.code !== 'ER_NO_SUCH_TABLE') {
            logger.error('[reserveAnnouncementSlot] Failed to reserve slot:', {
                error: error.message,
                code: error.code,
                guildId,
                platform,
                username,
                category: "streams"
            });
            return false;
        }
        return false;
    } finally {
        if (connection) connection.release();
    }
}

// Save announcement to database
async function saveAnnouncementToDatabase(guildId, platform, username, channelId, messageId, streamerId, discordUserId, streamStartedAt = null, deleteOnEnd = true, editOnEnd = false, pingMessageId = null) {
    let connection;
    try {
        // Convert ISO datetime to MySQL format if needed
        let mysqlDatetime = null;
        if (streamStartedAt) {
            try {
                const date = new Date(streamStartedAt);
                if (!isNaN(date.getTime())) {
                    mysqlDatetime = date.toISOString().slice(0, 19).replace('T', ' ');
                }
            } catch (e) {
                logger.warn('Failed to parse stream_started_at:', { streamStartedAt, error: e.message });
            }
        }

        connection = await pool.getConnection();
        await connection.query(
            `INSERT INTO live_announcements (guild_id, platform, username, channel_id, message_id, streamer_id, discord_user_id, stream_started_at, offline_check_count, delete_on_end, edit_on_end, ping_message_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
             ON DUPLICATE KEY UPDATE message_id = VALUES(message_id), stream_started_at = VALUES(stream_started_at), offline_check_count = 0, delete_on_end = VALUES(delete_on_end), edit_on_end = VALUES(edit_on_end), ping_message_id = COALESCE(VALUES(ping_message_id), ping_message_id), updated_at = CURRENT_TIMESTAMP`,
            [guildId, platform, username, channelId, messageId, streamerId, discordUserId, mysqlDatetime, deleteOnEnd ? 1 : 0, editOnEnd ? 1 : 0, pingMessageId]
        );
    } catch (error) {
        if (error.code !== 'ER_NO_SUCH_TABLE') {
            logger.error('Failed to save announcement to database:', { error, guildId, platform, username, category: "streams" });
        }
    } finally {
        if (connection) connection.release();
    }
}

/**
 * The announcement is drawn in a different style than the one now configured.
 *
 * This is a correctness gap, not a routine refresh, so it does not wait for POST_REFRESH_MS. It
 * self-limits — once redrawn, the stored style matches and this stops firing.
 */
function styleMismatched(announcementData, resolvedStyle) {
    return !!announcementData && announcementData.renderStyle !== resolvedStyle;
}

// Remember what the post now shows: the look for the next check, the rest for the team board (core/team-live-board.js)
async function updateAnnouncementContentState(guildId, platform, username, channelId, title, game, renderStyle = null, viewers = null, peak = null) {
    const count = (v) => (Number.isFinite(Number(v ?? NaN)) ? Number(v) : null);   // null: the platform does not tell
    try {
        await pool.execute(
            `UPDATE live_announcements SET last_title = ?, last_game = ?, render_style = ?, last_viewer_count = ?, peak_viewer_count = ?, last_edited_at = NOW()
              WHERE guild_id = ? AND platform = ? AND username = ? AND channel_id = ?`,
            [title ?? null, game ?? null, renderStyle, count(viewers), count(peak ?? viewers), guildId, platform, username, channelId]
        );
    } catch (error) {
        if (error.code !== 'ER_NO_SUCH_TABLE') {
            logger.warn(`[Stream Manager] Failed to persist embed content state for ${username}: ${error.message}`, { category: 'streams' });
        }
    }
}

// Update offline check count in database
async function updateOfflineCheckCount(guildId, platform, username, channelId, count) {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.query(
            'UPDATE live_announcements SET offline_check_count = ? WHERE guild_id = ? AND platform = ? AND username = ? AND channel_id = ?',
            [count, guildId, platform, username, channelId]
        );
    } catch (error) {
        if (error.code !== 'ER_NO_SUCH_TABLE') {
            logger.error('Failed to update offline check count in database:', { error, guildId, platform, username, count, category: "streams" });
        }
    } finally {
        if (connection) connection.release();
    }
}

// Delete announcement from database
async function deleteAnnouncementFromDatabase(guildId, platform, username, channelId) {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.query(
            'DELETE FROM live_announcements WHERE guild_id = ? AND platform = ? AND username = ? AND channel_id = ?',
            [guildId, platform, username, channelId]
        );
    } catch (error) {
        if (error.code !== 'ER_NO_SUCH_TABLE') {
            logger.error('Failed to delete announcement from database:', { error, guildId, platform, username, category: "streams" });
        }
    } finally {
        if (connection) connection.release();
    }
}

// Clear all announcements from both memory and database
async function clearAllAnnouncements() {
    let connection;
    try {
        connection = await pool.getConnection();
        await connection.query('DELETE FROM live_announcements');
        liveAnnouncements.clear();
        logger.info('Cleared all announcement state from memory and database', { category: "streams" });
    } catch (error) {
        if (error.code !== 'ER_NO_SUCH_TABLE') {
            logger.error('Failed to clear announcements from database:', { error, category: "streams" });
        }
        // Still clear memory even if database fails
        liveAnnouncements.clear();
    } finally {
        if (connection) connection.release();
    }
}

/**
 * Perform once-per-cycle setup tasks (load DB state, run cleanups).
 * Called by the scheduler ONCE before any bot's checkStreamers calls.
 */
async function performCycleSetup(client, cycleOptions = {}) {
    const { isFirstPass, shouldRunStaleCleanup, shouldRunUntrackedCleanup, shouldRunOrphanCleanup, currentPass } = cycleOptions;

    // Who streamers are (core/streamer-links.js): the links from before, once, then who signed in to an account since.
    if (isFirstPass || shouldRunOrphanCleanup) {
        try {
            if (isFirstPass) await adoptOldLinks();
            await refreshSignIns();
        } catch (error) {
            logger.warn(`[Stream Manager] Could not bring the streamers' links up to date: ${error.message}`, { category: "streams" });
        }
    }

    // Only load announcements from database on first pass to preserve in-memory counters
    if (isFirstPass) await loadAnnouncementsFromDatabase();

    // Somebody who was removed, paused or blocked while live: their post, and the live role that came with it (core/live-role-grants.js;
    // looked at from time to time as well, for servers that give a role and post nothing).
    const ended = await cleanupOrphanedAnnouncements(client);
    if (ended || isFirstPass || shouldRunOrphanCleanup) await cleanupLeftoverLiveRoles(client);

    if (isFirstPass) {
        // Deep scan on startup: scan full channel history to clear backlog of orphaned messages
        await cleanupUntrackedDiscordMessages(client, { deep: true });
        // Run age-based cleanup on startup to catch any stuck announcements immediately
        await cleanupStaleAnnouncementsByAge(client, { firstPass: true });
    }

    // Run periodic cleanup tasks
    if (shouldRunStaleCleanup) {
        logger.info(`[Stream Manager] Running periodic age-based cleanup (cycle #${currentPass})`, { category: "streams" });
        await cleanupStaleAnnouncementsByAge(client, { firstPass: isFirstPass });
    }

    // Stream history: close sessions nobody has seen live for hours (bot was down, streamer
    // untracked mid-stream). Cheap single UPDATE on the open_key index.
    if (isFirstPass || shouldRunStaleCleanup) {
        await closeStaleSessions();
    }

    if (shouldRunUntrackedCleanup) {
        logger.info(`[Stream Manager] Running untracked message cleanup (cycle #${currentPass})`, { category: "streams" });
        await cleanupUntrackedDiscordMessages(client);
    }

}

/**
 * Read what a stream check needs: the subscriptions (with their go-live filters, minus each server's
 * blocked streamers), the Twitch teams and the guild settings.
 *
 *   owner            a bot client: only the servers that bot owns (the scheduler's per-bot cycle).
 *                    null: every server (a go-live push, which then gives each server to its owner).
 *   onlyStreamerIds  a Set: only those streamers' subscriptions are read (filtered in SQL).
 *
 * The connection goes back to the pool before this returns. A check then spends seconds to minutes on
 * Discord and platform calls, and it must not hold a connection meanwhile: on 2026-11-26 a go-live ran
 * 26 bot passes at once, each holding one for its whole 90 s run, and the 30-connection pool ran dry
 * ("Queue limit reached") for everything else in the bot.
 */
async function loadStreamContext(owner, { onlyStreamerIds = null } = {}) {
    let connection;
    try {
        connection = await pool.getConnection();

        // Each bot handles only its own servers, so the default bot and a custom bot never process
        // the same subscription.
        const where = [];
        const queryParams = [];
        if (owner?.isDefaultBot) {
            // Default bot handles guilds NOT assigned to any custom bot
            where.push('sub.guild_id NOT IN (SELECT guild_id FROM guild_bot_mapping)');
        } else if (owner?.botId) {
            where.push('sub.guild_id IN (SELECT guild_id FROM guild_bot_mapping WHERE bot_id = ?)');
            queryParams.push(owner.botId);
        }
        /*
         * `paused` has to be honoured HERE. Two systems set subscriptions.paused — the monthly
         * leveling reset (everyone below level 3) and, as of streamer-departure, members who have
         * left the server — and both the poll cycle and the go-live push read subscriptions only
         * through this query.
         */
        where.push('sub.paused = 0');
        // Platforms the bot may not look at (core/paused-platforms.js): their rows stay, nobody is checked.
        where.push('s.platform NOT IN (?)');
        queryParams.push(PAUSED_PLATFORMS);
        if (onlyStreamerIds?.size) {
            where.push('s.streamer_id IN (?)');
            queryParams.push([...onlyStreamerIds]);
        }

        // Who the streamer is in each server: that server's own link, or their sign-in (core/streamer-links.js).
        const linkedUser = await linkedUserSql('sub', 's', connection);
        const [subscriptions] = await connection.query(
            `SELECT sub.subscription_id, sub.guild_id,
                    COALESCE(sub.announcement_channel_id, gc.announcement_channel_id) AS sub_channel_id,
                    sub.announcement_channel_id AS explicit_channel_id,
                    sub.live_role_id AS sub_role_id, sub.override_nickname, sub.override_avatar_url, sub.post_as_streamer,
                    sub.team_subscription_id, sub.delete_on_end, sub.edit_on_end, sub.custom_message, sub.ping_role_id, sub.tracking_origin,
                    s.streamer_id, ${linkedUser} AS discord_user_id, s.username, s.platform, s.profile_image_url, s.platform_user_id
             FROM subscriptions sub
             JOIN streamers s ON sub.streamer_id = s.streamer_id
             LEFT JOIN guild_config gc ON sub.guild_id COLLATE utf8mb4_unicode_ci = gc.guild_id COLLATE utf8mb4_unicode_ci
             WHERE ${where.join(' AND ')}`,
            queryParams
        );


        // Per-subscription go-live filters (category / title keywords), read separately so a database
        // without those columns still announces as before. See core/stream-alert-filters.js.
        await attachGoLiveFilters(connection, subscriptions);

        // Each server's "never announce these streamers" list (core/streamer-blocklist.js). A blocked
        // streamer's subscriptions in that server are left out of this run, so no go-live post of any kind
        // (alerts, shoutout channel, auto-tracked members, teams) is made for them there.
        const { dropped: blockedSubs } = await dropBlockedSubscriptions(subscriptions);
        if (blockedSubs.length) {
            const drop = new Set(blockedSubs);
            for (let i = subscriptions.length - 1; i >= 0; i--) if (drop.has(subscriptions[i])) subscriptions.splice(i, 1);
            logger.debug(`[Stream Manager] ${blockedSubs.length} subscription(s) skipped: on the server's blocked streamers list`, { category: "streams" });
        }

        const [teams] = await connection.query(
            'SELECT id, announcement_channel_id AS team_channel_id, live_role_id AS team_role_id, webhook_name AS team_webhook_name, webhook_avatar_url AS team_webhook_avatar FROM twitch_teams'
        );

        // A targeted read needs only the settings of the servers its subscriptions are in.
        const subGuildIds = onlyStreamerIds?.size ? [...new Set(subscriptions.map(s => s.guild_id))] : null;
        const [guildSettings] = subGuildIds && !subGuildIds.length ? [[]] : await connection.query(`
            SELECT
                g.guild_id,
                g.announcement_channel_id AS guild_channel_id,
                g.live_role_id AS guild_role_id,
                g.use_webhook_persona,
                g.stream_ignored_roles,
                g.announcement_message
            FROM guilds g
            ${subGuildIds ? 'WHERE g.guild_id IN (?)' : ''}
        `, subGuildIds ? [subGuildIds] : []);

        logger.debug(`[Stream Manager] Loaded ${subscriptions.length} subscriptions, ${teams.length} teams, ${guildSettings.length} guilds`, { category: "streams" });

        // Automatic subscriptions with no ping of their own ping their auto-track mapping's role (migration 553).
        applyAutoTrackPings(subscriptions, await loadAutoTrackPings(connection, subGuildIds));

        const teamsMap = new Map(teams.map(t => [t.id, t]));
        const guildsMap = new Map(guildSettings.map(g => {
            g.ignored_roles_set = new Set(
                g.stream_ignored_roles ? JSON.parse(g.stream_ignored_roles) : []
            );
            return [g.guild_id, g];
        }));

        return { subscriptions, teamsMap, guildsMap };
    } finally {
        if (connection) connection.release();
    }
}

/** Subscriptions grouped by streamer (platform + username): each streamer is checked once per pass. */
function groupSubscriptionsByStreamer(subscriptions) {
    // Group subscriptions by unique streamer
    const streamersToCheck = new Map();
    for (const sub of subscriptions) {
        const key = `${sub.platform}-${sub.username}`;
        if (!streamersToCheck.has(key)) {
            streamersToCheck.set(key, {
                streamerInfo: {
                    streamer_id: sub.streamer_id,
                    username: sub.username,
                    platform: sub.platform,
                    profile_image_url: sub.profile_image_url,
                    platform_user_id: sub.platform_user_id,
                },
                subscriptions: []
            });
        }
        streamersToCheck.get(key).subscriptions.push(sub);
    }
    return streamersToCheck;
}

/**
 * Twitch for all these streamers at once: 100 channels per question (utils/platforms/twitch.js liveStreams), not one or two
 * questions each. What it answered a moment ago comes from the shared cache, so bots that follow the same people ask once.
 * -> Map of lower-case name -> { isLive, streamData }. A name that is missing got no answer: not known, which is not "offline".
 */
async function askTwitch(streamers) {
    const states = new Map();
    const ask = [];
    for (const s of streamers) {
        const isLive = platformCache.peek('twitch', 'isLive', s.username);
        const streamData = (isLive && platformCache.peek('twitch', 'getDetails', s.username)) || null;
        if (isLive === undefined || (isLive && !streamData)) ask.push(s);
        else states.set(s.username.toLowerCase(), { isLive, streamData });
    }
    if (ask.length) {
        for (const [name, streamData] of await twitchApi.liveStreams(ask)) {
            platformCache.set('twitch', 'isLive', name, !!streamData);
            platformCache.set('twitch', 'getDetails', name, streamData);
            states.set(name, { isLive: !!streamData, streamData });
        }
    }
    return states;
}

/**
 * Run one streamer's check under the per-streamer wall-clock guard. A single hanging check (e.g. a
 * headless YouTube page.goto that never resolves) must NOT stall the whole cycle and starve every
 * streamer after it in the list. Abandon it and move on. Resolves to what the check returned (undefined: abandoned).
 */
async function runStreamerGuarded(streamerInfo, run) {
    let timer;
    try {
        return await Promise.race([
            run(),
            new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('per-streamer timeout')), PER_STREAMER_TIMEOUT_MS); }),
        ]);
    } catch (err) {
        logger.warn(`[Stream Manager] Skipped ${streamerInfo.username} (${streamerInfo.platform}) after ${PER_STREAMER_TIMEOUT_MS}ms: ${err.message}`, {
            category: "streams",
            streamer: streamerInfo.username,
            platform: streamerInfo.platform,
        });
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Give or take the live roles collected during a pass (Map guildId -> Map userId -> Map roleId -> op).
 *   mayTake  only the check of everybody takes roles: a go-live push looks at one channel, and the person may be live on another.
 *   unsure   "guild:member" of people who were live on a channel that gave no answer in this pass: nothing is taken from them.
 */
async function applyRoleOperations(roleOperationsByGuild, { mayTake = false, unsure = new Set() } = {}) {
    logger.debug(`[Stream Manager] Role operations map size: ${roleOperationsByGuild.size}`, { category: "streams" });
    for (const [guildId, userRoleMap] of roleOperationsByGuild.entries()) {
        logger.debug(`[Stream Manager] Processing role changes for guild ${guildId}, users: ${userRoleMap.size}`, { category: "streams", guildId });
        for (const [discordUserId, roleMap] of userRoleMap.entries()) {
            for (const [roleId, { shouldHaveRole, member, streamerName }] of roleMap.entries()) {
                try {
                    const guild = member.guild;
                    const liveRole = await guild.roles.fetch(roleId).catch(() => null);
                    if (!liveRole) {
                        logger.warn(`[Role Check] Could not fetch role ${roleId} in guild ${guildId}`, { category: "streams" });
                        continue;
                    }

                    const hasRole = member.roles.cache.has(roleId);
                    const waitKey = `${guildId}:${discordUserId}:${roleId}`;
                    if (shouldHaveRole || !hasRole) offlineForRole.delete(waitKey);
                    else {
                        if (!mayTake || shouldHaveRole === null || unsure.has(`${guildId}:${discordUserId}`)) continue;
                        const offlineChecks = (offlineForRole.get(waitKey) || 0) + 1;
                        offlineForRole.set(waitKey, offlineChecks);
                        if (offlineChecks < OFFLINE_GRACE_PERIOD) continue;
                    }

                    // Debug logging to understand why roles aren't being assigned
                    (!shouldHaveRole === !hasRole ? logger.debug : logger.info)(`[Role Check] User: ${member.user.tag}, Role: ${liveRole.name} (${roleId}), shouldHaveRole: ${shouldHaveRole}, hasRole: ${hasRole}, streamer: ${streamerName}`, {
                        category: "streams",
                        guildId: guild.id,
                        discordUserId
                    });

                    // The .catch() used to swallow the rejection and let the "Added/Removed
                    // live role" line log unconditionally underneath it — so a guild where
                    // every write was denied still produced a log full of successes.
                    // Branch on the outcome instead, and tell the owner: a 50013 here means
                    // their streamers silently never get their live role, and the only
                    // people who can fix it are in that server.
                    if (shouldHaveRole && !hasRole) {
                        try {
                            await member.roles.add(liveRole);
                            logger.info(`Added live role '${liveRole.name}' to ${member.user.tag}`, { guildId: guild.id, userId: member.id, streamer: streamerName, category: "streams" });
                            // Ledger of roles the bot gave, so one left behind can be taken back
                            // (core/live-role-grants.js). A role staff gave is never recorded.
                            recordLiveRoleGrant(guild.id, member.id, liveRole.id).catch(err =>
                                logger.warn(`[LiveRoles] could not record grant: ${err.message}`, { category: "streams" }));
                        } catch (e) {
                            logger.error(`Failed to add role:`, { error: e, guildId: guild.id, memberId: member.id, roleId: liveRole.id, category: "streams" });
                            await reportRoleAssignmentFailure({ guild, role: liveRole, error: e, action: 'add' });
                        }
                    } else if (!shouldHaveRole && hasRole) {
                        try {
                            await member.roles.remove(liveRole);
                            offlineForRole.delete(waitKey);
                            logger.info(`Removed live role '${liveRole.name}' from ${member.user.tag}`, { guildId: guild.id, userId: member.id, category: "streams" });
                            forgetLiveRoleGrant(guild.id, member.id, liveRole.id).catch(() => {});
                        } catch (e) {
                            logger.error(`Failed to remove role:`, { error: e, guildId: guild.id, memberId: member.id, roleId: liveRole.id, category: "streams" });
                            await reportRoleAssignmentFailure({ guild, role: liveRole, error: e, action: 'remove' });
                        }
                    }
                } catch (error) {
                    logger.error(`Error applying role changes for user ${discordUserId}:`, { error, guildId, category: "streams" });
                }
            }
        }
    }
}

/**
 * Main stream checking function.
 * cycleOptions is provided by the scheduler and shared across all bot calls in a cycle.
 * Returns how many streamers gave no answer (their platform refused or was down).
 */
async function checkStreamers(client, cycleOptions = {}) {
    const { currentPass = 0, onlyStreamerIds = null } = cycleOptions;
    // When onlyStreamerIds is a Set, this is a targeted check (rescanGuildStreamers): ONLY those streamers.
    const scoped = onlyStreamerIds instanceof Set ? onlyStreamerIds : null;
    let noAnswer = 0;

    logger.debug(`[Stream Manager] Cycle #${currentPass}: Normal check`, { category: "streams" });

    try {
        const botIdentifier = client.botId || client.user?.id || 'unknown';
        logger.debug(`[Stream Manager] Bot check - botId: ${botIdentifier}, isDefaultBot: ${client.isDefaultBot}`, { category: "streams" });

        const { subscriptions, teamsMap, guildsMap } = await loadStreamContext(client, { onlyStreamerIds: scoped });
        logger.debug(`[Stream Manager] Loaded ${subscriptions.length} subscriptions`, { category: "streams" });
        const streamersToCheck = groupSubscriptionsByStreamer(subscriptions);

        // Targeted run: keep only the streamers that were asked for.
        if (scoped) {
            for (const [key, { streamerInfo }] of streamersToCheck) {
                if (!scoped.has(String(streamerInfo.streamer_id))) streamersToCheck.delete(key);
            }
            logger.debug(`[Stream Manager] Targeted check for ${streamersToCheck.size} streamer(s) [${[...scoped].join(',')}]`, { category: "streams" });
        }

        logger.debug(`[Stream Manager] Checking ${streamersToCheck.size} unique streamers now...`, { category: "streams" });

        // Track role operations to batch them
        const roleOperationsByGuild = new Map();
        const unsure = new Set();
        const twitch = await askTwitch([...streamersToCheck.values()].map(s => s.streamerInfo).filter(s => s.platform === 'twitch'));

        let processedCount = 0;
        for (const { streamerInfo, subscriptions: subs } of streamersToCheck.values()) {
            processedCount++;
            logger.debug(`[Stream Manager] Processing streamer ${processedCount}/${streamersToCheck.size}: ${streamerInfo.username} (${streamerInfo.platform})`, {
                category: "streams",
                progress: `${processedCount}/${streamersToCheck.size}`,
                streamer: streamerInfo.username,
                platform: streamerInfo.platform
            });
            const known = await runStreamerGuarded(streamerInfo, async () => {
                const live = await resolveLiveState(streamerInfo, false, twitch);
                // A targeted check only gives (a post, a role). What ends is left to the check of everybody, which waits.
                if (live && (live.isLive || !scoped)) {
                    await processUniqueStreamer(client, streamerInfo, subs, guildsMap, teamsMap, roleOperationsByGuild, false, live);
                }
                return !!live;
            });
            if (!known && platformModules[streamerInfo.platform]) noAnswer++;
            if (!known && broadcastOpen(streamerInfo)) for (const s of subs) if (s.discord_user_id) unsure.add(`${s.guild_id}:${s.discord_user_id}`);
            logger.debug(`[Stream Manager] Completed processing streamer ${processedCount}/${streamersToCheck.size}: ${streamerInfo.username}`, {
                category: "streams",
                progress: `${processedCount}/${streamersToCheck.size}`
            });
        }

        logger.debug(`[Stream Manager] Finished checking all ${processedCount} streamers`, { category: "streams" });

        await applyRoleOperations(roleOperationsByGuild, { mayTake: !scoped, unsure });
    } catch (error) {
        logger.error("Failed to run stream checker process:", { error, category: "streams" });
        if (scoped) throw error;   // a rescan says so instead of "nothing new"
    }
    return noAnswer;
}

/**
 * Poll Helix stream details a few times, waiting for it to catch up to an EventSub go-live.
 * Bypasses platformCache (which may hold a stale null). Bounded so it never approaches the
 * 90s per-streamer guard: 6 tries, 3s apart ≈ 15s worst case, and it returns the instant details
 * appear. Returns null if Helix still hasn't caught up — the caller then skips this pass and the
 * next poll cycle (or the offline/online reconcile) will announce.
 */
async function fetchDetailsWithRetry(api, streamer, tries = 6, gapMs = 3000) {
    for (let i = 0; i < tries; i++) {
        await new Promise(r => setTimeout(r, gapMs));
        try {
            const data = await api.getStreamDetails(streamer.username);
            if (data) {
                logger.info(`[processUniqueStreamer] Helix details caught up for ${streamer.username} after ${(i + 1) * gapMs / 1000}s`, { category: "streams" });
                return data;
            }
        } catch { /* transient — keep trying */ }
    }
    return null;
}

/**
 * Announce ONE streamer immediately, across every bot that serves their guilds.
 *
 * Called by the Twitch EventSub webhook the instant a `stream.online` arrives — instead of waiting
 * for the minute cron to walk the whole list and reach this streamer. The shared work happens once:
 * one read of the streamer's subscriptions in every server, one live check, one detail fetch and one
 * history write. Each server's subscriptions then go to the bot that owns that server (the same split
 * the scheduler's per-bot passes use), and those bots post in parallel through the usual
 * processUniqueStreamer pipeline (announcer, dedup, slot reservation, live roles).
 *
 * Until 2026-11-27 this ran a whole checkStreamers pass per owning bot. A streamer tracked in servers
 * of 26 bots meant 26 reads of the full subscriptions table, 26 Helix detail fetches and 26 held
 * database connections, and the pool ran out on every go-live and go-offline.
 *
 * @param {string|number} streamerId  streamers.streamer_id
 * @param {{forceLive?: boolean, guildIds?: string[]|null}} [options]  forceLive: EventSub confirmed this streamer is
 *   ONLINE, so trust it over Helix's laggy isLive check (used for stream.online; false for stream.offline).
 *   guildIds: only these servers (core/feeds/announce-now.js: a subscription just created there, e.g. by auto-track
 *   seconds after the push had already read the streamer's subscriptions). Default: every server.
 */
async function checkStreamerNow(streamerId, { forceLive = false, guildIds = null } = {}) {
    const id = String(streamerId);
    // botManager.clients holds every bot INCLUDING the default one (keyed 'default').
    // allClientValues: bots in custom-bot workers too (reliability phase 3), as REST clients here
    const allClients = global.botManager?.clients
        ? (global.botManager.allClientValues?.() || [...global.botManager.clients.values()])
        : [];
    if (!allClients.length) {
        logger.warn(`[Stream Manager] EventSub check for ${streamerId}: no bot clients available`, { category: 'streams' });
        return;
    }
    try {
        // One read for every server that tracks this streamer, whichever bot owns it (core/feeds/fanout.js).
        const loaded = await loadStreamContext(null, { onlyStreamerIds: new Set([id]) });
        const { teamsMap, guildsMap } = loaded;
        const subscriptions = onlyGuilds(loaded.subscriptions, guildIds);
        if (!subscriptions.length) return;
        const subGuildIds = [...new Set(subscriptions.map(s => String(s.guild_id)))];
        const [mapRows] = await pool.query('SELECT guild_id, bot_id FROM guild_bot_mapping WHERE guild_id IN (?)', [subGuildIds]);
        const mapping = new Map(mapRows.map(r => [String(r.guild_id), String(r.bot_id)]));

        const roleOperationsByGuild = new Map();
        for (const { streamerInfo, subscriptions: subs } of groupSubscriptionsByStreamer(subscriptions).values()) {
            const { byOwner, unowned } = subscriptionsByOwner(allClients, subs, mapping);
            if (unowned.length) {
                logger.debug(`[Stream Manager] ${unowned.length} subscription(s) of ${streamerInfo.username} belong to a bot that is not loaded; skipped`, { category: 'streams' });
            }
            if (!byOwner.size) continue;
            // Live or not, the details and the history row: once for the streamer, shared by every bot.
            let live = null;
            await runStreamerGuarded(streamerInfo, async () => { live = await resolveLiveState(streamerInfo, forceLive); });
            // Only a stream that is running is handled here. What ends is left to the minute check, which waits for more answers.
            if (!live?.isLive) continue;
            // Each bot then posts to its own servers, all bots at once (their Discord rate limits are separate).
            await Promise.all([...byOwner].map(([client, ownSubs]) => runStreamerGuarded(streamerInfo, () =>
                processUniqueStreamer(client, streamerInfo, ownSubs, guildsMap, teamsMap, roleOperationsByGuild, forceLive, live))));
        }
        await applyRoleOperations(roleOperationsByGuild);
    } catch (error) {
        logger.error(`[Stream Manager] EventSub targeted check failed for streamer ${streamerId}`, { error: error.message, category: 'streams' });
    }
}

/**
 * Whether a streamer is live, and their stream details if so, worked out ONCE and shared by every
 * subscription and every bot that posts them. Also records the stream history observation.
 *
 * checkStreamerNow (a go-live push) calls this once and hands the result to each owning bot. It used
 * to run inside every bot's own pass: 26 bots each cleared the platform cache, asked Helix for the
 * details (with up to 6 retries) and wrote stream_uptime for the same broadcast (2026-11-26).
 *
 * Returns null when the streamer cannot be checked now (platform in backoff, no live checker,
 * or the check failed), and the caller then skips this streamer for this pass.
 * `twitch`: what askTwitch() found out for everybody of this pass; without it Twitch is asked about this one streamer.
 */
async function resolveLiveState(streamer, eventsubLive = false, twitch = null) {
    // Check if platform is in backoff due to rate limiting or errors
    if (isPlatformInBackoff(streamer.platform)) {
        logger.debug(`[processUniqueStreamer] Skipping ${streamer.username} - platform ${streamer.platform} in backoff`, {
            category: "streams"
        });
        return null;
    }

    const api = platformModules[streamer.platform];
    if (!api) {
        // De-spam: log this ONCE per platform per process. A bad platform row
        // (e.g. 'twitter' — not a stream platform) would otherwise re-trigger
        // this error every cycle for the life of the process.
        if (!_unsupportedPlatformsWarned.has(streamer.platform)) {
            _unsupportedPlatformsWarned.add(streamer.platform);
            logger.warn(`[processUniqueStreamer] Skipping streamers on "${streamer.platform}": no live checker for that platform (Instagram is not supported). Logged once per session.`, {
                category: "streams",
                platform: streamer.platform,
                availablePlatforms: Object.keys(platformModules)
            });
        }
        return null;
    }

    try {
        // OPTIMIZATION: Check if streamer has any active announcements
        const hasActiveAnnouncements = Array.from(liveAnnouncements.keys()).some(key =>
            key.includes(`-${streamer.platform}-${streamer.username}-`)
        );

        // NOTE: We no longer skip streamers without active announcements
        // This was causing new streams to be missed until the 5th pass
        // All streamers are now checked every pass to ensure timely announcements

        logger.debug(`[processUniqueStreamer] Calling api.isStreamerLive for ${streamer.username}...`, {
            category: "streams",
            hasActiveAnnouncements
        });
        // EventSub is authoritative and FASTER than Helix here. Twitch's stream.online fires the
        // moment the broadcast starts, but Helix GET /streams (what isStreamerLive polls) lags
        // 10-60s behind — and our 30s cache can hold a stale "offline" from a poll that ran just
        // before go-live. Re-gating the announcement on that laggy/cached signal is exactly why a
        // stream could be live for a minute+ with no post. So when EventSub already told us the
        // streamer is online, TRUST it: drop the stale cache and skip the Helix isLive gate.
        let isLive;
        let streamData = null;
        if (eventsubLive) {
            platformCache.invalidate(streamer.platform, streamer.username);
            isLive = true;
            logger.info(`[processUniqueStreamer] ${streamer.username} confirmed live via EventSub — skipping Helix isLive gate`, { category: "streams" });
        } else if (streamer.platform === 'twitch') {
            const state = (twitch || await askTwitch([streamer])).get(streamer.username.toLowerCase());
            if (!state) return null;
            ({ isLive, streamData } = state);
        } else {
            // Use platform cache to reduce API calls (30s TTL)
            isLive = await platformCache.get(
                streamer.platform,
                'isLive',
                streamer.username,
                () => api.isStreamerLive(streamer.username)
            );
        }

        // Record success for platform backoff tracking
        recordPlatformSuccess(streamer.platform);
        // First sighting of this broadcast, for the feed latency ledger (a push already noted its own time).
        if (isLive) noteLiveDetected(streamer.platform, streamer.username, eventsubLive ? 'push' : 'poll');
        logger.debug(`[processUniqueStreamer] isStreamerLive returned: ${isLive} for ${streamer.username}`, {
            category: "streams",
            isLive,
            streamer: streamer.username,
            platform: streamer.platform
        });

        if (isLive && !streamData) {
            logger.debug(`[processUniqueStreamer] Streamer ${streamer.username} is LIVE, fetching details...`, { category: "streams" });
            // Use platform cache for stream details (30s TTL)
            streamData = await platformCache.get(
                streamer.platform,
                'getDetails',
                streamer.username,
                () => api.getStreamDetails(streamer.username)
            );
            // Helix stream DETAILS lag behind stream.online just like isLive does (same endpoint),
            // so an EventSub-triggered announce often finds details still empty for the first few
            // seconds. Retry briefly (bypassing the cache, which may hold a stale null) so the embed
            // gets the real title/game/thumbnail instead of "Untitled Stream / N/A".
            if (!streamData && eventsubLive) {
                streamData = await fetchDetailsWithRetry(api, streamer);
                // For the check a minute from now: without this it reads the empty answer from before.
                if (streamData) platformCache.set(streamer.platform, 'getDetails', streamer.username, streamData);
            }
            logger.debug(`[processUniqueStreamer] getStreamDetails returned for ${streamer.username}:`, {
                category: "streams",
                hasData: !!streamData,
                title: streamData?.title,
                viewers: streamData?.viewer_count
            });
            if (!streamData) {
                logger.warn(`[Stream Manager] Streamer ${streamer.username} on ${streamer.platform} reported live but getStreamDetails returned null. Skipping announcement.`, { category: "streams" });
            }
        } else if (!isLive) {
            logger.debug(`[processUniqueStreamer] Streamer ${streamer.username} is NOT live`, { category: "streams" });
        }

        // Stream history (stream_uptime): one row per broadcast per channel, opened on a live
        // sighting and closed after a sustained offline. Never throws; see stream-session-recorder.js.
        await recordObservation(streamer, isLive, streamData);
        return { isLive, streamData };
    } catch (error) {
        // Only the platform's own answer to this request ("too many requests") pauses the platform. A text that says "rate limit" may
        // come from anywhere, and it stopped every streamer of the platform for minutes.
        if (Number(error.response?.status ?? error.status) === 429) recordPlatformFailure(streamer.platform, error);

        logger.error(`Error checking live state for ${streamer.username} on ${streamer.platform}:`, {
            error: error.message || error,
            stack: error.stack,
            category: "streams"
        });
        return null;
    }
}

/**
 * Process a unique streamer across the subscriptions in `client`'s servers. `sharedLive`, when given, is the
 * resolveLiveState() result the caller already worked out for this streamer.
 */
async function processUniqueStreamer(
    client,
    streamer,
    subscriptions,
    guildsMap,
    teamsMap,
    roleOperationsByGuild,
    eventsubLive = false,
    sharedLive = null
) {
    logger.debug(`[processUniqueStreamer] ENTRY: Processing ${streamer.username} on ${streamer.platform}`, {
        category: "streams",
        streamer: streamer.username,
        platform: streamer.platform,
        subscriptionCount: subscriptions.length
    });

    // A go-live push passes the live state it already worked out (resolveLiveState) so the check,
    // the detail fetch and the history write happen once per streamer, not once per bot.
    const live = sharedLive || await resolveLiveState(streamer, eventsubLive);
    if (!live) return;
    const { isLive, streamData } = live;

    try {

        const guildOperations = new Map();

        // Guilds where this streamer has a subscription hand-routed to a specific channel.
        // There, a second subscription that would only fall back to its TEAM's channel (a
        // streamer on two Twitch teams) still counts for tracking + live roles, but does not
        // post again — the guild already chose where this streamer is announced.
        const explicitlyRoutedGuilds = new Set(
            subscriptions.filter(s => s.explicit_channel_id).map(s => s.guild_id)
        );

        logger.debug(`[processUniqueStreamer] Processing ${subscriptions.length} subscriptions for ${streamer.username}`, {
            category: "streams",
            subscriptionCount: subscriptions.length
        });

        for (const sub of subscriptions) {
            const guildDefault = guildsMap.get(sub.guild_id);
            logger.debug(`[processUniqueStreamer] Processing subscription for guild ${sub.guild_id}`, {
                category: "streams",
                hasGuildDefault: !!guildDefault,
                subChannelId: sub.sub_channel_id,
                guildId: sub.guild_id
            });

            // Only skip if no guild default AND no custom channel configured
            if (!guildDefault && !sub.sub_channel_id) {
                logger.warn(`[processUniqueStreamer] No guild default or custom channel for ${sub.guild_id}, skipping`, {
                    category: "streams"
                });
                continue;
            }

            if (!guildOperations.has(sub.guild_id)) {
                const guild = await client.guilds.fetch(sub.guild_id).catch(() => null);
                if (!guild) continue;

                // The member this server links to them. A server can follow a streamer twice (once for a team).
                const linkedUserId = subscriptions.find(s => s.guild_id === sub.guild_id && s.discord_user_id)?.discord_user_id || null;
                let member = null;
                if (linkedUserId) {
                    member = await guild.members.fetch(linkedUserId).catch(() => null);
                }

                guildOperations.set(sub.guild_id, {
                    guild,
                    member,
                    linkedUserId,
                    guildDefault,
                    roleIds: new Set(),
                    channelAnnouncements: new Map()
                });
            }

            const guildOp = guildOperations.get(sub.guild_id);

            // If streamer has Discord link but is not a member, skip ONLY the role operations (not announcements)
            // Announcements should still be posted — the streamer doesn't need to be in the guild for that

            // Check if streamer has an ignored role (opt-out)
            if (guildOp.member && guildDefault?.ignored_roles_set?.size > 0) {
                const hasIgnoredRole = guildOp.member.roles.cache.some(r => guildDefault.ignored_roles_set.has(r.id));
                if (hasIgnoredRole) {
                    logger.info(`[processUniqueStreamer] Skipping ${streamer.username} in guild ${sub.guild_id} — member has ignored role`, {
                        category: "streams", streamer: streamer.username, guild_id: sub.guild_id
                    });
                    // They got it in the middle of a stream: the live role from before goes with this check.
                    const liveRole = sub.sub_role_id || teamsMap.get(sub.team_subscription_id)?.team_role_id || guildDefault.guild_role_id;
                    if (liveRole && guildOp.member.roles.cache.has(liveRole)) {
                        await takeBackLiveRole(guildOp.member, liveRole, 'They have a role now that leaves them out of live alerts')
                            .catch((e) => logger.warn(`[LiveRoles] Could not take live role ${liveRole} in ${sub.guild_id}: ${e.message}`, { category: "streams", guildId: sub.guild_id }));
                    }
                    continue;
                }
            }

            const team = sub.team_subscription_id ? teamsMap.get(sub.team_subscription_id) : null;

            const finalRoleId = sub.sub_role_id || team?.team_role_id || guildDefault.guild_role_id;
            let finalChannelId = sub.sub_channel_id || team?.team_channel_id || guildDefault.guild_channel_id;

            // Role-based routing ladder (subscribers > team > normal). Evaluated fresh on
            // every check against the member's live roles, so a lapsed sub falls back to
            // the normal channel on its own — nothing is baked into the subscription row.
            if (guildOp.member) {
                const routed = await resolveRoutedChannel({
                    guild: guildOp.guild,
                    member: guildOp.member,
                    currentChannelId: finalChannelId || null
                });
                if (routed) {
                    logger.info(`[processUniqueStreamer] ${streamer.username} matched live routing rule "${routed.rule.label || routed.rule.ruleId}" — announcing in ${routed.channelId} instead of ${finalChannelId || '(no channel)'}`, {
                        category: "streams",
                        guildId: sub.guild_id,
                        streamer: streamer.username,
                        fromChannel: finalChannelId || null,
                        toChannel: routed.channelId,
                        ruleId: routed.rule.ruleId
                    });
                    finalChannelId = routed.channelId;
                }
            }

            if (!sub.explicit_channel_id && sub.team_subscription_id && explicitlyRoutedGuilds.has(sub.guild_id)) {
                logger.info(`[processUniqueStreamer] ${streamer.username} is hand-routed elsewhere in ${sub.guild_id} — team subscription ${sub.subscription_id} applies roles only, no second announcement`, {
                    category: "streams", guildId: sub.guild_id, skippedChannel: finalChannelId || null
                });
                finalChannelId = null;
            }

            // A channel of another server, saved before the dashboard refused those: no post (utils/announcer.js checks again).
            if (finalChannelId && isForeignChannel(client.channels?.cache?.get(finalChannelId), sub.guild_id)) {
                if (!foreignChannelLogged.has(`${sub.guild_id}:${finalChannelId}`)) {
                    foreignChannelLogged.add(`${sub.guild_id}:${finalChannelId}`);
                    logger.warn(`[processUniqueStreamer] ${streamer.username} is not announced in ${sub.guild_id}: channel ${finalChannelId} belongs to another server`, { category: "streams", guildId: sub.guild_id });
                }
                finalChannelId = null;
            }

            logger.debug(`[processUniqueStreamer] Subscription channel resolution for ${streamer.username}`, {
                category: "streams",
                finalChannelId,
                finalRoleId,
                subChannelId: sub.sub_channel_id,
                teamChannelId: team?.team_channel_id,
                guildChannelId: guildDefault.guild_channel_id
            });

            if (finalRoleId) {
                guildOp.roleIds.add(finalRoleId);
            }

            if (finalChannelId) {
                if (!guildOp.channelAnnouncements.has(finalChannelId)) {
                    const webhookConfig = {
                        username: sub.override_nickname || team?.team_webhook_name || guildDefault?.guild_webhook_name || (guildOp.member ? guildOp.member.user.username : streamer.username),
                        avatarURL: sub.override_avatar_url || (guildOp.member ? guildOp.member.user.displayAvatarURL() : null) || streamer.profile_image_url || team?.team_webhook_avatar || guildDefault?.guild_webhook_avatar
                    };

                    guildOp.channelAnnouncements.set(finalChannelId, {
                        deleteOnEnd: sub.delete_on_end !== 0,
                        editOnEnd: sub.edit_on_end !== 0,
                        webhookConfig,
                        subscription: sub,
                        team: team
                    });
                }
            }
        }

        logger.debug(`[processUniqueStreamer] Starting guild operations for ${streamer.username}`, {
            category: "streams",
            guildCount: guildOperations.size,
            streamer: streamer.username
        });

        // Process each guild
        for (const [guildId, guildOp] of guildOperations.entries()) {
            const { guild, member, linkedUserId, roleIds, channelAnnouncements } = guildOp;

            logger.debug(`[processUniqueStreamer] Processing guild ${guildId} for ${streamer.username}`, {
                category: "streams",
                guildId,
                channelAnnouncementCount: channelAnnouncements.size,
                roleIdCount: roleIds.size,
                hasMember: !!member
            });

            // Track role operations
            if (member && roleIds.size > 0) {
                logger.debug(`[Stream Manager] Tracking role operations for ${streamer.username} in guild ${guildId}`, {
                    category: "streams",
                    discord_user_id: linkedUserId,
                    roleIdsCount: roleIds.size,
                    isLive,
                    hasStreamData: !!streamData
                });
                for (const roleId of roleIds) {
                    if (!roleOperationsByGuild.has(guildId)) {
                        roleOperationsByGuild.set(guildId, new Map());
                    }
                    if (!roleOperationsByGuild.get(guildId).has(linkedUserId)) {
                        roleOperationsByGuild.get(guildId).set(linkedUserId, new Map());
                    }

                    const userRoleMap = roleOperationsByGuild.get(guildId).get(linkedUserId);

                    // Live on one platform wins over everything another one says. Reported live without any details is
                    // not certain enough to give the role and no reason to take it (null). Offline comes last.
                    const shouldHaveRole = isLive ? (streamData ? true : null) : false;
                    const existingRole = userRoleMap.get(roleId);
                    if (!existingRole || (existingRole.shouldHaveRole !== true && shouldHaveRole !== false)) {
                        userRoleMap.set(roleId, { shouldHaveRole, member, streamerName: streamer.username });
                    }
                }
            }

            // Offline: a post in a channel this stream is not announced in any more (another channel was chosen, one of two
            // subscriptions was removed) ends with the stream too; nothing else looks at it.
            if (!isLive) {
                const mine = `${guildId}-${streamer.platform}-${streamer.username}-`;
                for (const [key, post] of liveAnnouncements) {
                    const channelId = key.startsWith(mine) ? key.slice(mine.length) : '';
                    if (/^\d+$/.test(channelId) && !channelAnnouncements.has(channelId)) {
                        channelAnnouncements.set(channelId, { deleteOnEnd: post.deleteOnEnd, editOnEnd: post.editOnEnd });
                    }
                }
            }

            // Handle announcements
            for (const [channelId, { deleteOnEnd, editOnEnd, webhookConfig, subscription, team }] of channelAnnouncements.entries()) {
                const announcementKey = `${guild.id}-${streamer.platform}-${streamer.username}-${channelId}`;
                let announcementData = liveAnnouncements.get(announcementKey);

                // PENDING means another cycle reserved the slot but hasn't posted yet — skip
                if (announcementData?.messageId === 'PENDING') {
                    logger.info(`[processUniqueStreamer] In-memory announcement is PENDING for ${streamer.username} in channel ${channelId} — skipping`, {
                        category: "streams", guildId: guild.id
                    });
                    continue;
                }

                // If not in memory, check database (for multi-bot instances)
                if (!announcementData) {
                    try {
                        const [dbAnnouncements] = await pool.execute(
                            `SELECT message_id, streamer_id, platform, username, discord_user_id, delete_on_end, edit_on_end, offline_check_count, ping_message_id, stream_started_at
                             FROM live_announcements
                             WHERE guild_id = ? AND platform = ? AND username = ? AND channel_id = ?`,
                            [guild.id, streamer.platform, streamer.username, channelId]
                        );
                        if (dbAnnouncements.length > 0) {
                            const dbAnn = dbAnnouncements[0];
                            // PENDING means another cycle reserved but hasn't posted yet — skip this streamer
                            if (dbAnn.message_id === 'PENDING') {
                                logger.info(`[processUniqueStreamer] DB announcement slot is PENDING for ${streamer.username} in channel ${channelId} — skipping (another cycle will post)`, {
                                    category: "streams", guildId: guild.id
                                });
                                continue;
                            }
                            announcementData = {
                                messageId: dbAnn.message_id,
                                pingMessageId: dbAnn.ping_message_id || null,
                                streamerId: dbAnn.streamer_id,
                                platform: dbAnn.platform,
                                username: dbAnn.username,
                                discordUserId: dbAnn.discord_user_id,
                                deleteOnEnd: dbAnn.delete_on_end,
                                editOnEnd: dbAnn.edit_on_end,
                                offlineCheckCount: dbAnn.offline_check_count,
                                startedAt: dbAnn.stream_started_at || null
                            };
                            // Populate in-memory cache
                            liveAnnouncements.set(announcementKey, announcementData);
                        }
                    } catch (error) {
                        if (error.code !== 'ER_NO_SUCH_TABLE') {
                            logger.error(`[processUniqueStreamer] Failed to check database for existing announcement:`, {
                                error: error.message,
                                category: "streams"
                            });
                        }
                    }
                }

                logger.debug(`[processUniqueStreamer] Processing channel ${channelId} for ${streamer.username}`, {
                    category: "streams",
                    channelId,
                    isLive,
                    hasStreamData: !!streamData,
                    hasAnnouncementData: !!announcementData,
                    announcementKey
                });

                if (isLive && streamData) {
                    // The post of their last stream could not be ended and is still tried: a new stream gets a post of its own. New only when
                    // both starts are known, or a stream that comes back would be posted twice.
                    if (announcementData && endTries.has(String(announcementData.messageId))) {
                        const [started, before] = [toMs(streamData.started_at), toMs(announcementData.startedAt)];
                        if (started != null && before != null && started - before > 60_000) {
                            deletePings(global.botManager ? global.botManager.getClientForGuild(guild.id) : client, guild.id, channelId, announcementData.pingMessageId);
                            liveAnnouncements.delete(announcementKey);
                            await deleteAnnouncementFromDatabase(guild.id, streamer.platform, streamer.username, channelId);
                            announcementData = undefined;
                        } else endTries.delete(String(announcementData.messageId));   // the same stream after all
                    }

                    // Live: what was counted against it is void, whether its post is redrawn now or not. In memory AND in the
                    // database (prevents age-based cleanup from seeing a stale DB counter after API blips).
                    if (announcementData?.offlineCheckCount > 0) {
                        announcementData.offlineCheckCount = 0;
                        await updateOfflineCheckCount(guild.id, streamer.platform, streamer.username, channelId, 0);
                    }

                    const resolvedRenderStyle = (await resolveRenderStyle({
                        guildId: guild.id,
                        channelId,
                        streamerId: streamer.streamer_id,
                    })).style;

                    // A post that is up has nothing to do until it is due again, or its server chose another look. utils/announcer.js
                    // holds an edit back when a channel has had its share for the minute; that post is still due the next minute, so
                    // in a channel with many live posts every one gets its turn.
                    const due = Date.now() - (announcementData?.refreshedAt || 0) >= POST_REFRESH_MS;
                    if (announcementData && !due && !styleMismatched(announcementData, resolvedRenderStyle)) continue;

                    logger[announcementData ? 'debug' : 'info'](`[processUniqueStreamer] Streamer is LIVE - creating/updating announcement for ${streamer.username}`, {
                        category: "streams",
                        hasAnnouncementData: !!announcementData,
                        channel: channelId,
                        guild: guild.id
                    });

                    try {
                        // Build platform URL
                        const platformUrl = channelUrl(streamer.platform, streamer.username) || `https://${streamer.platform}.com/${streamer.username}`;

                        const subContext = {
                            streamer_id: streamer.streamer_id,
                            username: streamer.username,
                            guild_id: guild.id,
                            profile_image_url: streamer.profile_image_url,
                            custom_message: subscription.custom_message,
                            ping_role_id: subscription.ping_role_id,
                            override_nickname: subscription.override_nickname,
                            override_avatar_url: subscription.override_avatar_url,
                            post_as_streamer: subscription.post_as_streamer ?? null,
                            discord_user_id: linkedUserId
                        };

                        const liveData = {
                            game: streamData.game_name || null,
                            title: streamData.title || null,
                            thumbnailUrl: streamData.thumbnail_url || null,
                            platform: streamer.platform,
                            url: streamData.url || platformUrl,
                            username: streamer.username,
                            profileImageUrl: streamer.profile_image_url || null,
                            // Rendered onto the announcement card
                            viewerCount: streamData.viewer_count ?? null,
                            peakViewers: broadcastPeak(streamer),
                            startedAt: streamData.started_at || null
                        };

                        // Debug: Log liveData for Kick
                        if (streamer.platform === 'kick') {
                            logger.info(`[Stream Manager] LiveData for ${streamer.username}:`, {
                                liveData: liveData,
                                streamData_thumbnail_url: streamData.thumbnail_url,
                                category: 'streams'
                            });
                        }

                        const guildSettings = guildOp.guildDefault;
                        const existingAnnouncement = announcementData ? { message_id: announcementData.messageId, ping_message_id: announcementData.pingMessageId || null } : null;

                        // If no existing announcement, check re-announcement cooldown first
                        // Prevents duplicates when Twitch API briefly flickers "offline" then back to "live"
                        if (!existingAnnouncement) {
                            // The subscription's category / title filter decides whether a NEW post is
                            // made. Re-checked every cycle, so a stream that switches into a matching
                            // category or title is announced then. Existing posts are not affected.
                            const filterCheck = goLivePasses(subscription, streamData);
                            if (!filterCheck.ok) {
                                const heldStart = streamData.started_at || null;
                                if (filterHeldStarts.get(announcementKey)?.startedAt !== heldStart) {
                                    if (filterHeldStarts.size > 5000) filterHeldStarts.clear();
                                    filterHeldStarts.set(announcementKey, { startedAt: heldStart, since: Date.now() });
                                }
                                logger.debug(`[processUniqueStreamer] ${streamer.username} not announced in ${channelId}: ${filterCheck.reason}`, {
                                    category: "streams", guildId: guild.id, subscriptionId: subscription.subscription_id
                                });
                                continue;
                            }
                            const cooldown = reAnnounceCooldowns.check(announcementKey, { startedAt: streamData.started_at || null });
                            if (!cooldown.allow) {
                                logger.info(`[processUniqueStreamer] Re-announcement cooldown active for ${streamer.username} — skipping (${Math.ceil(cooldown.remainingMs / 1000)}s remaining)`, {
                                    category: "streams",
                                    channelId,
                                    guildId: guild.id
                                });
                                continue;
                            }
                            if (cooldown.bypass) {
                                logger.info(`[processUniqueStreamer] ${streamer.username} restarted (new broadcast ${streamData.started_at}) after the offline cleanup removed the post — announcing now despite the re-announcement cooldown (once per ${RESTART_BYPASS_WINDOW_MS / 60_000} min)`, {
                                    category: "streams",
                                    channelId,
                                    guildId: guild.id
                                });
                            }

                            // This broadcast (same started_at) already had its go-live post in this channel and
                            // started a while ago: the post was deleted by hand or its tracking row was lost, and a
                            // new post now would be a late "went live" (with pings) for a stream that began hours
                            // earlier (audit D-4). The ledger keeps the started_at, so this survives restarts.
                            if (isLateRepost({
                                startedAt: streamData.started_at,
                                alreadyPosted: await goLivePosted({ platform: streamer.platform, streamerId: streamer.streamer_id, startedAt: streamData.started_at, channelId }),
                            })) {
                                if (!lateRepostLogged.has(announcementKey)) {
                                    if (lateRepostLogged.size > 5000) lateRepostLogged.clear();
                                    lateRepostLogged.add(announcementKey);
                                    logger.info(`[processUniqueStreamer] Not re-posting ${streamer.username} in ${channelId}: this broadcast (started ${streamData.started_at}) was already announced there`, {
                                        category: "streams", guildId: guild.id, channelId
                                    });
                                }
                                continue;
                            }

                            const reserved = await reserveAnnouncementSlot(
                                guild.id,
                                streamer.platform,
                                streamer.username,
                                channelId,
                                streamer.streamer_id,
                                linkedUserId,
                                deleteOnEnd,
                                editOnEnd,
                                [...channelAnnouncements.keys()]
                            );

                            if (!reserved) {
                                // Another instance already reserved/created this announcement
                                logger.info(`[processUniqueStreamer] Announcement slot already reserved for ${streamer.username}`, {
                                    category: "streams",
                                    channelId
                                });
                                continue;
                            }
                        }

                        // Get the correct bot client for this guild (supports multi-bot system)
                        const guildClient = global.botManager ? global.botManager.getClientForGuild(guild.id) : client;

                        // If creating a NEW announcement (not editing existing), check if there's
                        // already an orphaned "is LIVE on" message for this streamer in the channel.
                        // This prevents duplicate LIVE messages when stream flickers offline/online.
                        if (!existingAnnouncement) {
                            try {
                                const announceCh = await channelIn(guildClient, guild.id, channelId);
                                if (announceCh?.isTextBased()) {
                                    const recentMsgs = await announceCh.messages.fetch({ limit: 50 });
                                    const ours = ourIds(guildClient);
                                    for (const [oldMsgId, oldMsg] of recentMsgs) {
                                        if (!isOwnPost(oldMsg, ours) || isTestPost(oldMsg)) continue;
                                        const oldAuthor = oldMsg.embeds?.[0]?.author?.name || '';
                                        // Match this exact streamer's orphaned LIVE embed
                                        if (oldAuthor.includes(`${streamer.username} is LIVE on`) || oldAuthor.includes(`${streamer.username.charAt(0).toUpperCase() + streamer.username.slice(1)} is LIVE on`)) {
                                            // Don't touch tracked messages
                                            if (liveAnnouncements.has(announcementKey) || liveAnnouncements.get(announcementKey)?.messageId === oldMsgId) continue;

                                            // Check DB too
                                            const [trackedRow] = await pool.execute('SELECT id FROM live_announcements WHERE message_id = ?', [oldMsgId]);
                                            if (trackedRow.length > 0) continue;

                                            // Orphaned — clean it up
                                            if (editOnEnd || deleteOnEnd) await endPost(guildClient, { guildId: guild.id, channelId, messageId: oldMsgId, username: streamer.username, platform: streamer.platform }, { edit: !!editOnEnd });

                                            logger.info(`[processUniqueStreamer] Cleaned up orphaned LIVE message before creating new announcement`, {
                                                category: "streams", oldMessageId: oldMsgId, username: streamer.username, guildId: guild.id
                                            });
                                        }
                                    }
                                }
                            } catch (cleanupErr) {
                                // Non-fatal — orphan cleanup is best-effort
                                logger.warn(`[processUniqueStreamer] Failed pre-announcement orphan cleanup for ${streamer.username}: ${cleanupErr.message}`, {
                                    category: "streams"
                                });
                            }
                        }

                        const message = await updateAnnouncement(
                            guildClient,
                            subContext,
                            liveData,
                            existingAnnouncement,
                            guildSettings,
                            null, // channelSettings
                            team, // teamSettings
                            channelId
                        );

                        if (message && message.id) {
                            // Save to memory and database (reset offline counter since stream is live)
                            liveAnnouncements.set(announcementKey, {
                                messageId: message.id,
                                pingMessageId: message.pingMessageId || null,
                                streamerId: streamer.streamer_id,
                                platform: streamer.platform,
                                username: streamer.username,
                                discordUserId: linkedUserId,
                                deleteOnEnd: deleteOnEnd,
                                editOnEnd: editOnEnd,
                                offlineCheckCount: 0, // Reset counter since stream is live
                                startedAt: streamData.started_at || null,
                                renderStyle: resolvedRenderStyle,
                                refreshedAt: Date.now()
                            });

                            await saveAnnouncementToDatabase(
                                guild.id,
                                streamer.platform,
                                streamer.username,
                                channelId,
                                message.id,
                                streamer.streamer_id,
                                linkedUserId,
                                streamData.started_at || new Date(),
                                deleteOnEnd,
                                editOnEnd,
                                message.pingMessageId || null
                            );

                            // "Last notified" on the dashboard's streamer list: only a new post counts,
                            // not an edit of the one already up. Tolerates the column not existing yet.
                            if (!existingAnnouncement || existingAnnouncement.message_id !== message.id) {
                                // Feed latency ledger: stream start -> first sighting -> this post (core/feeds/latency-ledger.js).
                                const seen = liveDetection(streamer.platform, streamer.username);
                                const goLiveStart = streamData.started_at || null;
                                // Held back by the re-announcement cooldown: the delay is not pipeline latency (GoLiveSlow leaves it out).
                                const cooldownHeld = reAnnounceCooldowns.takeHeld(announcementKey, goLiveStart);
                                const filterHold = filterHeldStarts.get(announcementKey);
                                const filterDelayed = goLiveStart != null && filterHold?.startedAt === goLiveStart
                                    && Date.now() - filterHold.since >= FILTER_HOLD_MIN_MS;
                                filterHeldStarts.delete(announcementKey);
                                // Live before we could have announced it (subscription added mid-stream, the stream predates this
                                // process, or the go-live filter held it until now): a catch-up post, also left out of GoLiveSlow.
                                // Off the loop: one read, then the row.
                                (cooldownHeld ? Promise.resolve(null)
                                    : filterDelayed ? Promise.resolve('filter')
                                        : goLiveCatchUp({ startedAt: goLiveStart, subscriptionId: subscription.subscription_id }))
                                    .then((catchUp) => recordGoLive({
                                        platform: streamer.platform, streamerId: streamer.streamer_id, startedAt: goLiveStart,
                                        channelId, guildId: guild.id, messageId: message.id,
                                        detectedAt: seen?.at || null, path: seen?.path || (eventsubLive ? 'push' : 'poll'),
                                        note: cooldownHeld ? COOLDOWN_NOTE : catchUp ? CATCHUP_NOTE : null, catchUp,
                                    }))
                                    .catch(() => {});
                                import('./web-push/index.js').then((m) => m.pushGoLive(guild.id, streamer.username)).catch(() => {});   // Web Push: go-live post
                                pool.execute('UPDATE subscriptions SET last_announced_at = NOW() WHERE subscription_id = ?', [subscription.subscription_id])
                                    .catch((e) => { if (e.code !== 'ER_BAD_FIELD_ERROR') logger.warn(`[processUniqueStreamer] Could not record last_announced_at: ${e.message}`, { category: 'streams' }); });
                            }

                            await updateAnnouncementContentState(
                                guild.id, streamer.platform, streamer.username, channelId,
                                streamData.title || null, streamData.game_name || null,
                                resolvedRenderStyle, streamData.viewer_count, broadcastPeak(streamer)
                            );

                            logger.info(`[processUniqueStreamer] Announcement created/updated for ${streamer.username}`, {
                                category: "streams",
                                messageId: message.id
                            });

                        }
                    } catch (error) {
                        logger.error(`[processUniqueStreamer] Failed to create announcement for ${streamer.username}:`, {
                            error: error.message,
                            stack: error.stack,
                            guildId: guild.id,
                            channelId,
                            category: "streams"
                        });
                    }
                } else if (!isLive) {
                    // Stream is OFFLINE - handle cleanup with grace period
                    if (announcementData) {
                        const shouldDelete = announcementData.deleteOnEnd !== undefined ? announcementData.deleteOnEnd : deleteOnEnd;

                        // Increment offline check counter
                        const currentCount = (announcementData.offlineCheckCount || 0) + 1;
                        announcementData.offlineCheckCount = currentCount;

                        // Update in-memory counter
                        liveAnnouncements.set(announcementKey, announcementData);

                        // Persist offline counter to database
                        await updateOfflineCheckCount(guild.id, streamer.platform, streamer.username, channelId, currentCount);

                        logger.info(`[processUniqueStreamer] Streamer is OFFLINE (check ${currentCount}/${OFFLINE_GRACE_PERIOD}) for ${streamer.username}`, {
                            category: "streams",
                            hasAnnouncementData: !!announcementData,
                            channel: channelId,
                            guild: guild.id,
                            deleteOnEnd: shouldDelete,
                            offlineCheckCount: currentCount
                        });

                        try {
                            // Only delete after consecutive offline checks reach threshold
                            if (currentCount >= OFFLINE_GRACE_PERIOD) {
                                // Check edit_on_end flag (per-subscription, stored on announcement)
                                const shouldEdit = announcementData.editOnEnd !== undefined ? announcementData.editOnEnd : editOnEnd;

                                if (shouldEdit || shouldDelete) {
                                    // Get the correct bot client for this guild (supports multi-bot system)
                                    const guildClient = global.botManager ? global.botManager.getClientForGuild(guild.id) : client;

                                    // Marked as ended (regardless of deleteOnEnd) or deleted. The record goes when that worked, or is given up.
                                    const result = await endPost(guildClient, {
                                        guildId: guild.id, channelId, messageId: announcementData.messageId, pingMessageId: announcementData.pingMessageId,
                                        username: streamer.username, platform: streamer.platform, startedAt: announcementData.startedAt,
                                    }, { edit: !!shouldEdit });
                                    if (result !== 'again') {
                                        liveAnnouncements.delete(announcementKey);
                                        reAnnounceCooldowns.start(announcementKey, { kind: result === 'done' ? 'removed' : 'kept', startedAt: announcementData.startedAt || null });
                                        await deleteAnnouncementFromDatabase(guild.id, streamer.platform, streamer.username, channelId);
                                    }
                                    if (result === 'done') {
                                        logger.info(`[processUniqueStreamer] ${shouldEdit ? 'Edited announcement to stream-ended' : 'Deleted announcement'} for ${streamer.username} after ${currentCount} offline checks`, {
                                            category: "streams",
                                            deleted: !shouldEdit,
                                            offlineCheckCount: currentCount,
                                            guildId: guild.id
                                        });
                                    }
                                } else {
                                    // Keep Discord message but remove from live tracking
                                    // The message stays in the channel (deleteOnEnd=false) but we
                                    // stop counting this streamer as "live" in the dashboard
                                    // Delete the separate ping message since stream is over
                                    deletePings(global.botManager ? global.botManager.getClientForGuild(guild.id) : client, guild.id, channelId, announcementData.pingMessageId);
                                    liveAnnouncements.delete(announcementKey);
                                    reAnnounceCooldowns.start(announcementKey, { kind: 'kept', startedAt: announcementData.startedAt || null });
                                    await deleteAnnouncementFromDatabase(guild.id, streamer.platform, streamer.username, channelId);

                                    logger.info(`[processUniqueStreamer] Removed live tracking for ${streamer.username} (deleteOnEnd=false, Discord message kept)`, {
                                        category: "streams",
                                        deleted: false,
                                        dbRecordRemoved: true,
                                        messageId: announcementData.messageId,
                                        offlineCheckCount: currentCount
                                    });
                                }
                            } else {
                                logger.info(`[processUniqueStreamer] Grace period active for ${streamer.username} - waiting for ${OFFLINE_GRACE_PERIOD - currentCount} more offline check(s)`, {
                                    category: "streams",
                                    offlineCheckCount: currentCount,
                                    remainingChecks: OFFLINE_GRACE_PERIOD - currentCount
                                });
                            }
                        } catch (error) {
                            logger.error(`[processUniqueStreamer] Failed to cleanup announcement for ${streamer.username}:`, {
                                error: error.message,
                                stack: error.stack,
                                guildId: guild.id,
                                channelId,
                                category: "streams"
                            });
                        }
                    }
                }
            }
        }

    } catch (error) {
        // Discord or the database, for this one streamer: what the platform said is known by now (resolveLiveState).
        logger.error(`Error processing unique streamer ${streamer.username} on ${streamer.platform}:`, {
            error: error.message || error,
            stack: error.stack,
            category: "streams"
        });
    }
}

function getLiveAnnouncements() {
    return liveAnnouncements;
}


/**
 * Check every tracked streamer of a guild now. Used by the `/stream livecheck` admin command and the
 * dashboard "Rescan live" button.
 *
 * fresh: the platforms are asked again instead of using an answer from a moment ago. Nobody is assumed to be live: until
 * 2026-12-29 everybody was, which took over 20 minutes in a large server and wrote streams that never happened.
 *
 * Returns a summary: how many streamers were in scope, how many gave an answer,
 * and how many were newly announced (vs. already in live_announcements for this guild).
 */
async function rescanGuildStreamers(guildId, { fresh = true } = {}) {
    const connection = await pool.getConnection();
    let subs;
    try {
        [subs] = await connection.query(
            `SELECT DISTINCT s.streamer_id, s.username, s.platform
             FROM subscriptions sub
             JOIN streamers s ON s.streamer_id = sub.streamer_id
             WHERE sub.guild_id = ? AND sub.paused = 0 AND sub.departed_at IS NULL`,
            [guildId]);
    } finally { connection.release(); }

    if (!subs.length) {
        return { scope: 0, scanned: 0, announced: 0, errors: 0, streamers: [] };
    }

    // Capture pre-scan announcement ids so we can tell what the rescan newly added
    const [preRows] = await pool.query(
        'SELECT streamer_id, message_id FROM live_announcements WHERE guild_id = ?', [guildId]);
    const preAnnounced = new Set(preRows.map(r => String(r.streamer_id)));
    // The dashboard remembers the posts of an earlier scan, and does not hear when the bot ended them: those are forgotten here.
    const posted = new Set(preRows.map(r => String(r.message_id)));
    for (const [key, a] of liveAnnouncements) {
        if (key.startsWith(`${guildId}-`) && !posted.has(String(a.messageId))) liveAnnouncements.delete(key);
    }

    const ids = new Set(subs.map(s => String(s.streamer_id)));
    if (fresh) for (const s of subs) platformCache.invalidate(s.platform, s.username);
    const allClients = global.botManager?.clients ? (global.botManager.allClientValues?.() || [...global.botManager.clients.values()]) : [];
    // Only the client that owns this guild loads its subscriptions (see the guild filter in
    // checkStreamers): the mapped custom bot, else the default bot. Running every client made a
    // rescan take minutes, because each one re-checked these streamers for its own guilds too.
    const [[mapping]] = await pool.query(
        'SELECT bot_id FROM guild_bot_mapping WHERE guild_id = ? LIMIT 1', [guildId]);
    const owner = mapping
        ? allClients.find(c => !c.isDefaultBot && String(c.botId) === String(mapping.bot_id))
        : allClients.find(c => c.isDefaultBot);
    const clients = owner ? [owner] : allClients;
    let errors = 0, noAnswer = 0;
    for (const client of clients) {
        try { noAnswer += await checkStreamers(client, { onlyStreamerIds: ids, currentPass: 'rescan' }); }
        catch (e) { errors++; logger.warn(`[Stream Manager] rescanGuildStreamers error for ${guildId}: ${e.message}`); }
    }

    // Measure what the rescan surfaced
    const [postRows] = await pool.query(
        'SELECT streamer_id, username, channel_id FROM live_announcements WHERE guild_id = ?', [guildId]);
    const nowLive = postRows.filter(r => !preAnnounced.has(String(r.streamer_id)));

    return {
        scope: subs.length,
        scanned: subs.length - noAnswer,
        noAnswer,
        announced: nowLive.length,
        errors,
        newlyLive: nowLive.map(r => ({ streamerId: String(r.streamer_id), username: r.username, channelId: r.channel_id })),
    };
}

export {
    performCycleSetup,
    checkStreamers,
    checkStreamerNow,
    rescanGuildStreamers,
    getLiveAnnouncements,
    clearAllAnnouncements
};
