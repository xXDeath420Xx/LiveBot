/**
 * The ping role of an auto-track mapping (guild_streamer_auto_track.ping_role_id, migration 553).
 *
 * A subscription keeps its own ping role when it has one. A subscription automatic tracking made
 * (tracking_origin 'member') and that has none pings its server's mapping's role instead: the mapping with the same
 * announcement channel, else the server's first mapping with a ping. Hand-added and team subscriptions are never
 * given one: staff chose their setup. Read at announce time, so changing a mapping's ping role applies to every
 * member it already subscribed, whichever path (presence, Kick sweep, cross-pollinate) made the subscription.
 */
import logger from '../utils/logger.js';
import { normalizePingRole } from './auto-track-rules.js';

/**
 * Enabled mappings that ping, by server: Map guildId -> [{ channelId, roleId }] in mapping order.
 * @param {{query: Function}} connection
 * @param {string[]|null} guildIds only these servers (null = all)
 */
export async function loadAutoTrackPings(connection, guildIds = null) {
    const map = new Map();
    if (Array.isArray(guildIds) && !guildIds.length) return map;
    let rows;
    try {
        [rows] = await connection.query(
            `SELECT guild_id, announcement_channel_id, ping_role_id FROM guild_streamer_auto_track
             WHERE enabled = 1 AND ping_role_id IS NOT NULL${guildIds ? ' AND guild_id IN (?)' : ''} ORDER BY auto_id`,
            guildIds ? [guildIds] : []
        );
    } catch (err) {
        // A database without migration 553 announces exactly as before; nothing else may stop announcements either.
        if (err?.code !== 'ER_BAD_FIELD_ERROR') logger.warn(`[Auto-track ping] mapping ping roles not read: ${err.message}`, { category: 'streams' });
        return map;
    }
    for (const r of rows || []) {
        const roleId = normalizePingRole(r.ping_role_id);
        if (!roleId) continue;
        const g = String(r.guild_id);
        if (!map.has(g)) map.set(g, []);
        map.get(g).push({ channelId: String(r.announcement_channel_id || ''), roleId });
    }
    return map;
}

/** The mapping's ping role for this subscription, or null (it has its own, is not automatic, or nothing pings). */
export function autoTrackPingFor(sub, pings) {
    if (!sub || sub.ping_role_id || sub.team_subscription_id || sub.tracking_origin !== 'member') return null;
    const rules = pings?.get(String(sub.guild_id));
    if (!rules?.length) return null;
    const channel = String(sub.explicit_channel_id || sub.sub_channel_id || '');
    return (rules.find(r => r.channelId === channel) || rules[0]).roleId;
}

/** Fill in the mapping's ping on automatic subscriptions without one (in memory only; the rows are not changed). */
export function applyAutoTrackPings(subscriptions, pings) {
    let n = 0;
    for (const sub of subscriptions || []) {
        const roleId = autoTrackPingFor(sub, pings);
        if (roleId) { sub.ping_role_id = roleId; n++; }
    }
    return n;
}
