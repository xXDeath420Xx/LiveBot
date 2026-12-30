/*
 * Locked voice channels (table voice_channel_guards, migrations 103, 118 and 121): only the chosen roles and people may be in such a
 * channel, and anyone else who joins it is disconnected straight away (events/voiceStateUpdate.js). Set on the dashboard's
 * Utilities page (POST /manage/:guildId/voice-locks/add, edit and remove); until 2026-12-29 rows were only ever written by hand.
 *
 * One row per channel. allowed_user_id and allowed_role_id are from before the lists (allowed_user_ids, allowed_role_ids, comma
 * separated): both are read, the page saves the lists only.
 */
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';

const ID = /^\d{15,22}$/;
const LIST_CHARS = 512;   // the width of the two list columns
const LOCKABLE = [ChannelType.GuildVoice, ChannelType.GuildStageVoice];
const ids = (...v) => [...new Set(v.filter(Boolean).join(',').split(',').map((s) => s.trim()).filter(Boolean))];

/** A row as { channelId, roleIds, userIds, admins }. */
export function lockFromRow(row) {
    return {
        channelId: String(row.channel_id),
        roleIds: ids(row.allowed_role_id, row.allowed_role_ids),
        userIds: ids(row.allowed_user_id, row.allowed_user_ids),
        admins: Number(row.allow_admins) === 1,
    };
}

/** May this person be in the locked channel? */
export function mayJoin(lock, userId, member) {
    return lock.userIds.includes(String(userId))
        || lock.roleIds.some((id) => member?.roles?.cache?.has(id))
        || (lock.admins && member?.permissions?.has(PermissionFlagsBits.Administrator) === true);
}

/** The lock on a channel, or null. */
export async function getLock(guildId, channelId, { db = pool } = {}) {
    const [rows] = await db.execute('SELECT * FROM voice_channel_guards WHERE guild_id = ? AND channel_id = ?', [String(guildId), String(channelId)]);
    return rows[0] ? lockFromRow(rows[0]) : null;
}

/** A server's locks for the page. canMove: false when the bot may not disconnect people there, null when that is not known. */
export async function listLocks(guildId, guild = null, { db = pool } = {}) {
    const [rows] = await db.execute('SELECT * FROM voice_channel_guards WHERE guild_id = ? ORDER BY created_at, channel_id', [String(guildId)]);
    const me = guild?.members?.me;
    return rows.map((row) => {
        const lock = lockFromRow(row);
        const perms = me ? guild.channels?.cache?.get(lock.channelId)?.permissionsFor?.(me) : null;
        return { ...lock, canMove: perms ? perms.has(PermissionFlagsBits.MoveMembers) : null };
    });
}

/**
 * The page's form as { lock }, or { error }: what the page shows.
 * guild: the bot's view of the server; null when it cannot be seen right now (then ids are only checked for their form).
 */
export function lockFromForm(body, guild = null) {
    const channelId = String(body?.channel_id || '').trim();
    if (!ID.test(channelId) || (guild && !LOCKABLE.includes(guild.channels.cache.get(channelId)?.type))) return { error: 'choose a voice channel of this server' };
    const roleIds = [...new Set([body.role_ids].flat().map((v) => String(v ?? '').trim()))]
        .filter((id) => ID.test(id) && (!guild || (id !== guild.id && guild.roles.cache.has(id))));
    const userIds = [...new Set(String(body.user_ids ?? '').split(/[\s,;]+/).filter(Boolean).map((v) => v.replace(/^<@!?(\d+)>$/, '$1')))];
    if (userIds.some((id) => !ID.test(id))) return { error: 'under People, enter user IDs only' };
    const admins = !!body.allow_admins;
    if (!roleIds.length && !userIds.length && !admins) return { error: 'choose at least one role or person, or let administrators in' };
    if (roleIds.join(',').length > LIST_CHARS || userIds.join(',').length > LIST_CHARS) return { error: 'that list is too long: give those people one role and choose that role' };
    return { lock: { channelId, roleIds, userIds, admins } };
}

export async function saveLock(guildId, { channelId, roleIds, userIds, admins }, { db = pool } = {}) {
    await db.execute(
        `INSERT INTO voice_channel_guards (guild_id, channel_id, allowed_user_id, allowed_role_id, allowed_role_ids, allowed_user_ids, allow_admins)
         VALUES (?, ?, '', NULL, ?, ?, ?)
         ON DUPLICATE KEY UPDATE allowed_user_id = VALUES(allowed_user_id), allowed_role_id = VALUES(allowed_role_id),
            allowed_role_ids = VALUES(allowed_role_ids), allowed_user_ids = VALUES(allowed_user_ids), allow_admins = VALUES(allow_admins)`,
        [String(guildId), String(channelId), roleIds.join(',') || null, userIds.join(',') || null, admins ? 1 : 0]);
}

export async function removeLock(guildId, channelId, { db = pool } = {}) {
    const [r] = await db.execute('DELETE FROM voice_channel_guards WHERE guild_id = ? AND channel_id = ?', [String(guildId), String(channelId ?? '')]);
    return (r?.affectedRows ?? 0) > 0;
}
