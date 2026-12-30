/*
 * One live channel for several servers (cross_network_notifications, posted by jobs/cross-network-scheduler.js): a channel of one server shows
 * who is live in the servers that were chosen for it, one card per person.
 *
 * include_guild_ids (migration 712) are those servers. Whose streamers are shown elsewhere is for their own staff to say, so a server can
 * only be chosen by somebody who runs it too, and its staff can take it out again on their own page. NULL means every server with the bot:
 * the one channel of the bot's owner that existed before there was a page, and nothing here makes another.
 */
import pool from '../utils/db.js';

/** Something the person can put right (400) or try again (503); the message is shown to them. */
export class SharedLiveError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

const list = (json) => { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

/** The servers a row shows, or null for every server. */
export const serversOf = (row) => (row.include_guild_ids == null ? null : list(row.include_guild_ids));

/** The live rows a shared channel shows: from its servers only. */
export function rowsFor(row, liveRows) {
    const servers = serversOf(row);
    return servers === null ? liveRows : liveRows.filter((r) => servers.includes(String(r.guild_id)));
}

async function namesOf(ids) {
    const names = new Map();
    for (const id of ids) {
        const [[g]] = await pool.execute('SELECT guild_name FROM guilds WHERE guild_id = ?', [id]);
        names.set(id, g?.guild_name || 'A server');
    }
    return names;
}

/**
 * What the page shows: { channelId, everyServer, servers: [{ id, name }], without: [names] }, or null when this server has no shared channel.
 * exceptServers belongs to the owner's channel for every server: the ones it leaves out, kept as they are.
 */
export async function sharedLiveOf(guildId) {
    const [[row]] = await pool.execute('SELECT * FROM cross_network_notifications WHERE target_guild_id = ? AND enabled = 1 ORDER BY id DESC LIMIT 1', [guildId]);
    if (!row) return null;
    const servers = serversOf(row), names = await namesOf(servers || []);
    return { channelId: String(row.target_channel_id), everyServer: servers === null, exceptServers: row.exclude_guild_ids ?? null, servers: (servers || []).map((id) => ({ id, name: names.get(id) })), without: list(row.exclude_streamer_usernames) };
}

/** The other servers whose shared channel shows this server's streamers: [{ id, name }]. The owner's channel for every server is not among them. */
export async function shownElsewhere(guildId) {
    const [rows] = await pool.execute('SELECT * FROM cross_network_notifications WHERE enabled = 1');
    const ids = [...new Set(rows.filter((r) => String(r.target_guild_id) !== String(guildId) && serversOf(r)?.includes(String(guildId))).map((r) => String(r.target_guild_id)))];
    const names = await namesOf(ids);
    return ids.map((id) => ({ id, name: names.get(id) }));
}

/**
 * Make or change the shared channel of a server. `servers` are ids; one can be added only when `await runs(id)` says this person runs that server,
 * the ones that are in already may stay. Left out (undefined) they stay as they are, which is how "every server" stays.
 */
export async function saveSharedLive(guildId, { channelId, servers, without = [], runs }) {
    const now = await sharedLiveOf(guildId), had = (now?.servers || []).map((s) => s.id);
    let include;
    if (servers === undefined && now?.everyServer) include = null;
    else {
        const wanted = [...new Set((Array.isArray(servers) ? servers : []).map(String))];
        for (const id of wanted.filter((x) => !had.includes(x))) if (!(await runs(id))) throw new SharedLiveError('You can only choose servers you run yourself.');
        if (!wanted.length) throw new SharedLiveError('Choose at least one server.');
        include = JSON.stringify(wanted);
    }
    const names = [...new Set(without.map((n) => String(n).trim().replace(/^@/, '').toLowerCase()).filter(Boolean))].slice(0, 500);
    // Another channel is another row. The old one goes off after the new one is there; the job takes the cards of a row that is off down.
    await pool.execute(
        `INSERT INTO cross_network_notifications (target_guild_id, target_channel_id, include_guild_ids, exclude_guild_ids, exclude_streamer_usernames, enabled, delete_on_end) VALUES (?, ?, ?, ?, ?, 1, 1)
         ON DUPLICATE KEY UPDATE include_guild_ids = VALUES(include_guild_ids), exclude_guild_ids = VALUES(exclude_guild_ids), exclude_streamer_usernames = VALUES(exclude_streamer_usernames), enabled = 1, delete_on_end = 1`,
        [guildId, channelId, include, include === null ? now.exceptServers : null, JSON.stringify(names)]);
    await pool.execute('UPDATE cross_network_notifications SET enabled = 0 WHERE target_guild_id = ? AND target_channel_id <> ?', [guildId, channelId]);
}

/** Stop: the job takes the cards down within a minute. False when there was none. */
export async function stopSharedLive(guildId) {
    const [r] = await pool.execute('UPDATE cross_network_notifications SET enabled = 0 WHERE target_guild_id = ? AND enabled = 1', [guildId]);
    return r.affectedRows > 0;
}

/** This server's streamers are not shown in the shared channel of `targetId` any more. False when they were not. */
export async function leaveSharedLive(guildId, targetId) {
    const [rows] = await pool.execute('SELECT * FROM cross_network_notifications WHERE target_guild_id = ?', [targetId]);
    let left = false;
    for (const row of rows) {
        const servers = serversOf(row);
        if (!servers?.includes(String(guildId))) continue;
        await pool.execute('UPDATE cross_network_notifications SET include_guild_ids = ? WHERE id = ?', [JSON.stringify(servers.filter((id) => id !== String(guildId))), row.id]);
        left = true;
    }
    return left;
}

export default { serversOf, rowsFor, sharedLiveOf, shownElsewhere, saveSharedLive, stopSharedLive, leaveSharedLive };
