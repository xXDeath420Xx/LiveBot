/**
 * Auto-track beyond Twitch (migration 517, core/auto-track-rules.js has the rules).
 *
 *   YouTube  a member's Discord "Streaming" status with a YouTube URL, on a mapping with track_youtube = 1, subscribes
 *            the channel that owns that stream the same way Twitch is subscribed (announcement channel, live role,
 *            stream-end setting from the mapping). Live checks are the existing ones (utils/platforms/youtube.js).
 *   Kick     Discord shows no Kick status, so mappings with track_kick = 1 are swept instead: members who signed in to
 *            their Kick account with us are subscribed on Kick. A Kick channel somebody only typed in another server
 *            does not count here (core/streamer-links.js). The sweep runs when a mapping is saved or turned on, at
 *            startup and every six hours. Live checks: utils/platforms/kick.js.
 *
 * Both are fallbacks, like Twitch auto-track: a member who already has a subscription on that platform in the server,
 * or a team subscription there, or was set up there by hand on any platform (utils/hand-added-subscription.js), is
 * left alone, and the server's blocked streamers list is respected. Neither copies
 * the subscription to other servers (Twitch auto-track's cross-pollination is unchanged and Twitch only).
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { findBlockedStreamer, isStreamerIdBlocked, isDiscordUserBlocked } from './streamer-blocklist.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { memberHasHandAddedSubscription } from '../utils/hand-added-subscription.js';
import { linkedUserSql, linkInServer, signedInAccounts } from './streamer-links.js';
import { noteAutoAdded } from './auto-track-note.js';
import {
    normalizeAutoTrackConfig, matchAutoTrackConfig, findStreamerRole, shouldGrantStreamerRole, pickKickCandidates, rotate,
} from './auto-track-rules.js';

const MAX_KICK_MEMBER_FETCHES = 100;   // REST member fetches per sweep of one server (cached members cost nothing)
const sweepRunning = new Set();
const sweepOffset = new Map();         // guildId -> where the next capped sweep starts in the candidate list

/** Whether the member has reached the mapping's level (0 = no gate). Same check as the Twitch path. */
export async function passesLevelGate(client, guildId, userId, minLevel) {
    if (!(minLevel > 0)) return true;
    const lm = client?.levelingManager;
    let level = 0;
    if (lm?.getUserRank) {
        const rank = await lm.getUserRank(guildId, userId).catch(() => null);
        level = Number(rank?.level) || 0;
    }
    return level >= minLevel;
}

/** Give the server's "Streamer" role when the mapping says so (grant_streamer_role). Never throws. */
export async function grantStreamerRoleIfEnabled(guild, member, config, platformLabel) {
    try {
        const role = findStreamerRole(guild.roles.cache.values());
        if (!shouldGrantStreamerRole(config, role, role ? member.roles.cache.has(role.id) : true)) return false;
        await member.roles.add(role, `Auto-detected as ${platformLabel} streamer`);
        logger.info(`[AutoTrack] Auto-assigned Streamer role to ${member.user.tag} in guild ${guild.id}`, { category: 'streams' });
        return true;
    } catch (err) {
        logger.debug(`[AutoTrack] Could not assign Streamer role: ${err.message}`, { category: 'streams' });
        return false;
    }
}

/**
 * True when the member has a subscription on `platform`, or a team subscription, in the server, or was set up
 * there by hand on any platform (utils/hand-added-subscription.js: staff picked their channel, so auto-track adds
 * no second announcement of them).
 */
async function memberAlreadyTracked(guildId, userId, platform) {
    const [rows] = await pool.execute(
        `SELECT sub.subscription_id FROM subscriptions sub
         JOIN streamers s ON sub.streamer_id = s.streamer_id
         WHERE sub.guild_id = ? AND ${await linkedUserSql()} = ? AND (s.platform = ? OR sub.team_subscription_id IS NOT NULL)
         LIMIT 1`,
        [guildId, userId, platform]
    );
    return rows.length > 0 || memberHasHandAddedSubscription(guildId, userId);
}

/** The subscription auto-track creates, with the mapping's channel, live role and stream-end setting. */
async function insertAutoTrackSubscription(guildId, streamerId, config) {
    const [existing] = await pool.execute(
        'SELECT subscription_id FROM subscriptions WHERE guild_id = ? AND streamer_id = ? LIMIT 1', [guildId, streamerId]);
    if (existing.length) return false;
    try {
        await pool.execute(
            // 'member': auto-track subscribes a member's own stream, so leaving the server should retire it.
            "INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, live_role_id, delete_on_end, edit_on_end, tracking_origin) VALUES (?, ?, ?, ?, ?, ?, 'member')",
            [guildId, streamerId, config.announcement_channel_id, config.live_role_id || null,
             config.delete_on_end ?? 1, config.edit_on_end ?? 0]
        );
    } catch (err) {
        // Two sweeps (or a sweep and a presence event) raced to the same row: unique_subscription kept one.
        if (err?.code === 'ER_DUP_ENTRY') return false;
        throw err;
    }
    return true;
}

/**
 * YouTube: called from presenceUpdate when a Streaming activity with a YouTube URL starts.
 * @param parsed parseYouTubeStreamUrl(url): { channelId } | { videoId } | { url }
 * @returns {Promise<boolean>} whether a subscription was created
 */
export async function autoTrackYouTube({ guild, member, configs, parsed, client }) {
    const config = matchAutoTrackConfig(configs, 'youtube', id => member.roles.cache.has(id));
    if (!config || !parsed) return false;
    const guildId = guild.id;
    const userId = member.id;
    if (!(await passesLevelGate(client, guildId, userId, config.min_level))) {
        logger.debug(`[AutoTrack] YouTube: skipping ${userId}, below level ${config.min_level}`, { guildId, category: 'streams' });
        return false;
    }
    if (await isDiscordUserBlocked(guildId, userId)) return false;
    if (await memberAlreadyTracked(guildId, userId, 'youtube')) return false;

    let channelId = parsed.channelId || null;
    let name = null;
    try {
        const yt = await import('../utils/platforms/youtube-resolve.js');
        if (!channelId && parsed.videoId) channelId = await yt.resolveYouTubeVideoChannelId(parsed.videoId);
        if (!channelId && parsed.url) channelId = (await yt.resolveYouTubeChannelId(parsed.url).catch(() => null))?.channelId || null;
        if (channelId) name = (await yt.youtubeHandles([channelId])).get(channelId) || null;
    } catch (err) {
        logger.debug(`[AutoTrack] YouTube: could not resolve the channel: ${err.message}`, { guildId, category: 'streams' });
    }
    if (!channelId) {
        logger.info(`[AutoTrack] YouTube: could not tell which channel ${member.user.tag} is streaming on`, { guildId, parsed, category: 'streams' });
        return false;
    }

    // The post and the lists show the name. Without an answer it is the code for now; jobs/twitch-identity-sync.js puts the handle there.
    name ||= channelId;

    if (await findBlockedStreamer(guildId, { platform: 'youtube', platformUserId: channelId, username: name })) {
        logger.debug(`[AutoTrack] YouTube: ${channelId} is on the blocked streamers list of guild ${guildId}`, { category: 'streams' });
        return false;
    }

    // One row per channel, whoever added it: by hand it is stored under its handle, which is its id there too (resolve-identity.js).
    const [found] = await pool.execute(
        "SELECT streamer_id FROM streamers WHERE platform = 'youtube' AND (platform_user_id IN (?, ?) OR username IN (?, ?)) LIMIT 1",
        [channelId, name, channelId, name]
    );
    let streamerId;
    if (found.length) {
        streamerId = found[0].streamer_id;
    } else {
        const [ins] = await pool.execute(
            'INSERT INTO streamers (platform, platform_user_id, username, guild_id) VALUES (?, ?, ?, ?)',
            ['youtube', channelId, name, guildId]
        );
        streamerId = ins.insertId;
        logger.info(`[AutoTrack] Auto-registered YouTube channel ${name} (${channelId}, ${userId})`, { guildId, category: 'streams' });
    }

    if (!(await insertAutoTrackSubscription(guildId, streamerId, config))) return false;
    await linkInServer({ guildId, streamerId, userId, source: 'seen' });
    await noteAutoAdded({ guildId, streamerId, platform: 'youtube', name });
    logger.info(`[AutoTrack] Auto-subscribed guild ${guildId} to YouTube ${channelId} -> #${config.announcement_channel_id}`, {
        guildId, streamerId, category: 'streams',
    });
    await grantStreamerRoleIfEnabled(guild, member, config, 'YouTube');
    return true;
}

/**
 * Kick: subscribe members of this server who signed in to their Kick account, under mappings with track_kick = 1.
 * @returns {Promise<number>} subscriptions created
 */
export async function sweepLinkedKick(client, guildId, configs) {
    const kickConfigs = (configs || []).map(normalizeAutoTrackConfig).filter(c => c.track_kick);
    if (!kickConfigs.length) return 0;
    const guild = client?.guilds?.cache?.get(guildId);
    if (!guild || sweepRunning.has(guildId)) return 0;
    // The main bot leaves a server served by a custom bot to that bot (same check as every gateway event).
    if (client.isDefaultBot && await shouldIgnoreGuild(guildId)) return 0;
    sweepRunning.add(guildId);
    let created = 0;
    try {
        const kick = [...(await signedInAccounts()).values()].filter(a => a.platform === 'kick');
        if (!kick.length) return 0;
        const [known] = await pool.query("SELECT streamer_id, username, platform_user_id FROM streamers WHERE platform = 'kick' AND platform_user_id IN (?)", [kick.map(a => a.accountId)]);
        const rows = known.map(s => ({ ...s, discord_user_id: kick.find(a => a.accountId === String(s.platform_user_id)).userId }));
        if (!rows.length) return 0;
        const linked = await linkedUserSql();
        // Skipped: members with Kick or a team here, and members set up here by hand on any platform
        // (utils/hand-added-subscription.js, the same rule in bulk).
        const [skip] = await pool.execute(
            `SELECT DISTINCT ${linked} AS discord_user_id FROM subscriptions sub JOIN streamers s ON sub.streamer_id = s.streamer_id
             WHERE sub.guild_id = ? AND ${linked} IS NOT NULL AND (s.platform = 'kick' OR sub.team_subscription_id IS NOT NULL
                OR (sub.tracking_origin <> 'member' AND sub.departed_at IS NULL))`,
            [guildId]
        );
        const [subscribed] = await pool.execute('SELECT DISTINCT streamer_id FROM subscriptions WHERE guild_id = ?', [guildId]);
        const candidates = pickKickCandidates(rows, {
            skipUserIds: new Set(skip.map(r => String(r.discord_user_id))),
            subscribedStreamerIds: new Set(subscribed.map(r => Number(r.streamer_id))),
        });

        // Candidates are every member who signed in to Kick, of every server. With the whole member list cached, nobody else
        // is fetched; otherwise the fetch budget starts where the last sweep stopped, so the same non-members do
        // not use it up on every sweep.
        const fullCache = guild.members.cache.size >= (Number(guild.memberCount) || Infinity);
        const start = sweepOffset.get(guildId) || 0;
        const ordered = fullCache ? candidates : rotate(candidates, start);
        let fetches = 0;
        let looked = 0;
        for (const c of ordered) {
            looked++;
            try {
                let member = guild.members.cache.get(String(c.discord_user_id));
                if (!member) {
                    if (fullCache) continue;
                    if (fetches >= MAX_KICK_MEMBER_FETCHES) { looked--; break; }
                    fetches++;
                    member = await guild.members.fetch(String(c.discord_user_id)).catch(() => null);
                }
                if (!member || member.user?.bot) continue;
                const config = matchAutoTrackConfig(kickConfigs, 'kick', id => member.roles.cache.has(id));
                if (!config) continue;
                if (!(await passesLevelGate(client, guildId, member.id, config.min_level))) continue;
                if (await isDiscordUserBlocked(guildId, member.id)) continue;
                if (await isStreamerIdBlocked(guildId, c.streamer_id)) continue;
                if (!(await insertAutoTrackSubscription(guildId, c.streamer_id, config))) continue;
                created++;
                await noteAutoAdded({ guildId, streamerId: c.streamer_id, platform: 'kick', name: c.username, how: 'signin' });
                logger.info(`[AutoTrack] Auto-subscribed guild ${guildId} to linked Kick ${c.username} (${member.id}) -> #${config.announcement_channel_id}`, {
                    guildId, streamerId: c.streamer_id, category: 'streams',
                });
                await grantStreamerRoleIfEnabled(guild, member, config, 'Kick');
            } catch (err) {
                // One bad row never stops the sweep.
                logger.warn('[AutoTrack] Kick sweep: candidate failed', { error: err.message, guildId, streamerId: c.streamer_id, category: 'streams' });
            }
        }
        if (!fullCache && candidates.length) sweepOffset.set(guildId, (start + looked) % candidates.length);
    } catch (err) {
        logger.error('[AutoTrack] Kick sweep failed', { error: err.message, guildId, category: 'streams' });
    } finally {
        sweepRunning.delete(guildId);
    }
    if (created) logger.info(`[AutoTrack] Kick sweep subscribed ${created} linked member(s) in guild ${guildId}`, { category: 'streams' });
    return created;
}
