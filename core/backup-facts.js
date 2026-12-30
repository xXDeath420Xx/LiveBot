/*
 * The saved backups of a server, and what each of them could not hold: private channels the bot cannot see
 * (core/hidden-channels.js) and members Discord did not send. The Backups page and /admin backup show the same lines.
 */
import { PLACEHOLDER_NAME, isPlaceholderCopy } from './hidden-channels.js';

const NEEDLE = `"name":"${PLACEHOLDER_NAME}"`;   // as JSON.stringify writes it; copies from before 29 December 2026

/** { lastKnown, leftOut, members, memberCount } of one snapshot. */
export function backupFacts(snapshot) {
    const d = snapshot?.discord ?? snapshot ?? {};
    const placeholders = [...(d.categories || []), ...(d.channels || [])].filter(isPlaceholderCopy).length;
    return {
        lastKnown: Number(snapshot?.meta?.hidden?.lastKnown) || 0,
        leftOut: (Number(snapshot?.meta?.hidden?.leftOut) || 0) + placeholders,
        members: Array.isArray(d.members) ? d.members.length : null,
        memberCount: Number(snapshot?.meta?.memberCount) || 0,
    };
}

/** What a backup could not hold, in short lines for people. Empty when it holds everything. */
export function backupGaps({ lastKnown = 0, leftOut = 0, members = null, memberCount = 0 }) {
    const n = (count) => `${count} private channel${count === 1 ? '' : 's'}`;
    const out = [];
    if (leftOut) out.push(`${n(leftOut)} not saved: the bot could not see ${leftOut === 1 ? 'it' : 'them'}`);
    if (lastKnown) out.push(`${n(lastKnown)} saved as an earlier backup had ${lastKnown === 1 ? 'it' : 'them'}: the bot could not see ${lastKnown === 1 ? 'it' : 'them'}`);
    // The count includes people who joined or left during the fetch, so a handful of difference means nothing.
    if (members !== null && members < memberCount * 0.95) out.push(`Roles of ${members} of ${memberCount} members`);
    return out;
}

/** Every saved backup of a server, newest first, with `gaps`. The snapshots themselves stay in the database. */
export async function listBackups(pool, guildId) {
    const [rows] = await pool.execute(
        `SELECT id, guild_id, snapshot_name, created_by_id, created_at,
                JSON_VALUE(snapshot_json, '$.meta.hidden.lastKnown') AS last_known, JSON_VALUE(snapshot_json, '$.meta.hidden.leftOut') AS left_out,
                (LENGTH(snapshot_json) - LENGTH(REPLACE(snapshot_json, ?, ''))) DIV ? AS placeholders,
                JSON_LENGTH(snapshot_json, '$.discord.members') AS members, JSON_VALUE(snapshot_json, '$.meta.memberCount') AS member_count
           FROM server_backups WHERE guild_id = ? ORDER BY created_at DESC`,
        [NEEDLE, NEEDLE.length, guildId]);
    return rows.map(({ last_known, left_out, placeholders, members, member_count, ...row }) => ({
        ...row,
        gaps: backupGaps({
            lastKnown: Number(last_known) || 0, leftOut: (Number(left_out) || 0) + (Number(placeholders) || 0),
            members: members == null ? null : Number(members), memberCount: Number(member_count) || 0,
        }),
    }));
}
