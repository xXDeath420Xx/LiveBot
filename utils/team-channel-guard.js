/**
 * A Twitch team's announcement channels announce that team's members only: the hourly team sync
 * (core/team-sync.js) decides who is in them. Automatic subscriptions that use a server's default
 * channel (utils/streamer-cross-pollinate.js) must not land there, or a streamer from another server
 * is announced as if they were on the team (owner, 2026-12-01: a third team).
 *
 * Pure: no database. The caller reads the twitch_teams rows.
 */

/** guild id -> Set of that guild's team channel ids, from twitch_teams rows. */
export function teamChannelMap(rows) {
    const map = new Map();
    for (const r of rows || []) {
        const key = String(r.guild_id);
        const set = map.get(key) || new Set();
        for (const c of [r.announcement_channel_id, r.members_announcement_channel_id, r.subscribers_announcement_channel_id]) {
            if (c) set.add(String(c));
        }
        map.set(key, set);
    }
    return map;
}

/** True when channelId is one of guildId's team announcement channels. */
export function isTeamChannel(map, guildId, channelId) {
    if (!channelId || !guildId) return false;
    return map.get(String(guildId))?.has(String(channelId)) === true;
}
