/*
 * Release from quarantine, in one place: /admin mod quarantine enable:False (commands/admin/admin-mod-handler.js) and the Release
 * button on the dashboard's Quarantine page.
 *
 * quarantined_users holds the roles a member had, and it is the only copy. So the row goes only after Discord gave the roles back; if
 * Discord refuses, or the member cannot be read right now, everything stays as it was and the release can be tried again. Somebody
 * who has left the server has nothing to be given back to: they are only taken off the list.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { keptOutProblem } from './reward-roles.js';

/** quarantined_users.previous_roles → array of role ids (tolerates a malformed value). */
export function savedRoleIds(value) {
    if (!value) return [];
    try {
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string' && id.length > 0) : [];
    } catch { return []; }
}

/** Quarantine takes every role away, so what gives roles by itself leaves these members alone. */
export async function isQuarantined(guildId, userId) {
    const [rows] = await pool.execute('SELECT 1 FROM quarantined_users WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
    return rows.length > 0;
}

/** The longest timeout Discord allows. */
export const LONGEST_TIMEOUT_MS = 28 * 86_400_000;

/**
 * Shut a member out: give them the quarantine role, or, when that role has staff permissions by now, Discord's own timeout for as long as
 * Discord allows. Their other roles and the record in quarantined_users are the caller's.
 * @returns {Promise<{ text: string, fix: string, line: string } | null>}  why it became a timeout (say so); null: they have the role
 */
export async function shutOut(member, role, reason) {
    const problem = keptOutProblem(role, 'quarantine');
    if (problem) await member.timeout(LONGEST_TIMEOUT_MS, reason);
    else await member.roles.add(role, reason);
    return problem;
}

/**
 * The way back from shutOut: the role goes, or the timeout that stood in for it, which is told from a mute by its length.
 * @param {Date|string|null} since  quarantined_users.quarantined_at
 */
export async function letIn(member, quarantineRoleId, since, reason) {
    if (quarantineRoleId && member.roles.cache.has(quarantineRoleId)) await member.roles.remove(quarantineRoleId, reason);
    else if (since && (member.communicationDisabledUntilTimestamp ?? 0) - new Date(since).getTime() > LONGEST_TIMEOUT_MS - 3600_000) await member.timeout(null, reason);
}

/** Does this timeout stand in for the quarantine role? It ends 28 days after the date in the record; a mute, or a timeout staff shortened, does not. */
const standsIn = (until, since) => Math.abs(until - new Date(since).getTime() - LONGEST_TIMEOUT_MS) < 3600_000;

/**
 * A timeout that stands in for the role ends after 28 days, the quarantine does not: shut the member out again on its last day, and write
 * down the new date. Called every hour. A timeout that staff ended or changed by hand is left alone.
 */
export async function renewShutOuts({ now = Date.now(), guildOf = (id) => globalThis.botManager?.getClientForGuild?.(id)?.guilds?.cache?.get(id) } = {}) {
    const [due] = await pool.execute(`SELECT guild_id, user_id, quarantined_at FROM quarantined_users
        WHERE quarantined_at BETWEEN NOW() - INTERVAL 29 DAY AND NOW() - INTERVAL 27 DAY`);
    let renewed = 0;
    for (const { guild_id: guildId, user_id: userId, quarantined_at: since } of due) {
        const guild = guildOf(guildId);
        const member = await guild?.members.fetch({ user: userId, force: true }).catch(() => null);   // from Discord, not from memory: staff may have let them go just now
        const until = member?.communicationDisabledUntilTimestamp ?? 0;
        if (until < now || !standsIn(until, since)) continue;
        const [[config]] = await pool.execute('SELECT quarantine_role_id FROM quarantine_config WHERE guild_id = ?', [guildId]);
        const role = guild.roles.cache.get(config?.quarantine_role_id);
        if (!role) continue;
        try {
            await shutOut(member, role, 'Still in quarantine');
            await pool.execute('UPDATE quarantined_users SET quarantined_at = NOW() WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
            renewed++;
        } catch (err) { logger.warn(`[Quarantine] could not renew the timeout of a quarantined member in ${guildId}: ${err.message}`); }
    }
    return renewed;
}

// Discord: Unknown Member, Unknown User
const GONE = new Set([10007, 10013]);

/**
 * @param {import('discord.js').Guild} guild   from the bot that serves this server, not always the main bot
 * @param {string} userId
 * @param {{ reason: string }} opts            for Discord's audit log
 * @returns {Promise<{ left: boolean, hadRecord: boolean, restored: number, notRestored: number }>}
 *          throws, with nothing deleted, when Discord did not do it
 */
export async function releaseFromQuarantine(guild, userId, { reason }) {
    const [[row]] = await pool.execute('SELECT previous_roles, quarantined_at FROM quarantined_users WHERE guild_id = ? AND user_id = ?', [guild.id, userId]);
    const saved = savedRoleIds(row?.previous_roles);
    let member = null;
    try {
        member = await guild.members.fetch(userId);
    } catch (err) {
        if (!GONE.has(Number(err?.code))) throw err;
    }
    // Only roles that still exist and that the bot is allowed to hand out.
    let restorable = [];
    if (member) {
        const [[config]] = await pool.execute('SELECT quarantine_role_id FROM quarantine_config WHERE guild_id = ?', [guild.id]);
        const quarantineRoleId = config?.quarantine_role_id || null;
        restorable = saved.map((id) => guild.roles.cache.get(id))
            .filter((role) => role && !role.managed && role.id !== guild.id && role.id !== quarantineRoleId && role.editable);
        if (restorable.length) await member.roles.add(restorable, reason);
        await letIn(member, quarantineRoleId, row?.quarantined_at, reason);
    }
    await pool.execute('DELETE FROM quarantined_users WHERE guild_id = ? AND user_id = ?', [guild.id, userId]);
    return { left: !member, hadRecord: !!row, restored: restorable.length, notRestored: member ? saved.length - restorable.length : 0 };
}

/** What a release did, in one or two sentences; `who` is the member's name. */
export function releaseText(who, { left, hadRecord, restored, notRestored }) {
    if (left) return `${who} is no longer in the server, so they were only taken off the list.`;
    if (!hadRecord) return `${who} has been released from quarantine. No saved roles were on record for them, so none were given back.`;
    return `${who} has been released from quarantine. ${restored} role(s) restored.`
        + (notRestored > 0 ? ` ${notRestored} could not be restored (deleted, managed, or above my highest role).` : '');
}

export default { LONGEST_TIMEOUT_MS, isQuarantined, letIn, releaseFromQuarantine, renewShutOuts, releaseText, savedRoleIds, shutOut };
