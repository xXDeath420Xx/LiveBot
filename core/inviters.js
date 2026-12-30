/**
 * Who brings in new members, and how many of those are still here (29 December 2026): "Who invited them" on Server insights and a line in
 * the weekly recap. From the invite each join was made with (invite_tracker_logs, written by core/log-manager.js: what Discord itself has on
 * record, else the invite whose use count went up). Those rows are kept for 180 days.
 *
 * Somebody who left and came back counts once, for the invite they used last. Members who hid from leaderboards or turned message logging
 * off are counted and never named.
 */
import pool from '../utils/db.js';
import { everyone } from './all-members.js';
import { mayBeNamedClause } from './privacy-settings.js';

/**
 * @param {import('discord.js').Guild} guild
 * @param {{ from?: Date|null, to?: Date|null }} [opts]  only joins in this time; without it everything that is kept
 * @returns {Promise<{ inviters: { id: string, member: object|null, joined: number, recent: number, here: number|null }[],
 *          unknown: number, hidden: number, complete: boolean }>}
 *          most joins first. recent: in the last 30 days; here: how many of them are still in the server, null when Discord did not send the
 *          member list; unknown: joined without anybody's invite on record; hidden: through members who are not named
 */
export async function loadInviters(guild, { from = null, to = null } = {}) {
    const [rows] = await pool.execute(
        `SELECT inviter_id, user_id, (\`timestamp\` >= NOW() - INTERVAL 30 DAY) AS recent, (${mayBeNamedClause('inviter_id')}) AS named
           FROM invite_tracker_logs
          WHERE guild_id = ? AND event_type = 'join' ${from ? 'AND `timestamp` >= ? AND `timestamp` < ?' : ''} ORDER BY id`,
        [String(guild.id), ...(from ? [from, to] : [])]);
    const result = { inviters: [], unknown: 0, hidden: 0, complete: true };
    if (!rows.length) return result;

    const { members, complete } = await everyone(guild, { timeMs: 15_000, freshMs: 10 * 60_000 });
    result.complete = complete;
    const lastInvite = new Map(rows.map((r) => [String(r.user_id), r]));
    const byInviter = new Map();
    for (const [userId, r] of lastInvite) {
        const id = String(r.inviter_id);
        if (!/^\d{15,20}$/.test(id)) { result.unknown++; continue; }
        if (!Number(r.named)) { result.hidden++; continue; }
        if (!byInviter.has(id)) byInviter.set(id, { id, member: members.get(id) ?? null, joined: 0, recent: 0, here: complete ? 0 : null });
        const inviter = byInviter.get(id);
        inviter.joined++;
        if (Number(r.recent)) inviter.recent++;
        if (complete && members.has(userId)) inviter.here++;
    }
    result.inviters = [...byInviter.values()].sort((a, b) => b.joined - a.joined || b.recent - a.recent || (a.id < b.id ? -1 : 1));
    return result;
}

/** The three people who brought in the most, for the weekly recap; bots that make invites are not people. '' when nobody did. */
export function invitersLine({ inviters }) {
    return inviters.filter((i) => !i.member?.user?.bot).slice(0, 3)
        .map((i, n) => `${n + 1}. <@${i.id}> — ${i.joined}${i.here !== null && i.here < i.joined ? ` (${i.here} still here)` : ''}`).join('\n');
}
