/*
 * Temporary voice channels (join-to-create): a member who joins a creator channel gets a room of their own
 * (events/voiceStateUpdate.js). One row of temp_channel_config per creator channel; a server without one has them off. The
 * list on the dashboard's Utilities page (POST /manage/:guildId/temp-channels/save and /remove) and /admin temp-channel
 * (commands/admin/admin.js) both go through here, so the same rules hold.
 *
 *   listCreators(guildId, guild) → [{ channelId, categoryId, name, roleId, limit, missing }]
 *                                  missing: what the bot lacks in that category to make rooms (guild null: not known, none)
 *   creatorFrom(input, guild) → { creator } | { error }        input: the fields of the form
 *   saveCreator(guildId, creator, { was }) → { error } | {}    was: the creator channel the form was opened for
 *   describeCreator(creator, guild) → one line for replies and for Recent changes
 *   disableTempChannels(guildId, { creatorChannelId }) → how many creator channels were taken off
 * Rooms that exist already are left alone; they go when they empty. Tested in tests/temp-channels.test.js.
 */
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';

const ID = /^\d{15,22}$/;
const MAX_LIMIT = 99;          // Discord's own
export const DEFAULT_NAME = '{username}\'s Channel';
const NEEDS = [['ManageChannels', 'Manage Channels'], ['MoveMembers', 'Move Members']];
const text = (v) => String(v ?? '').trim();

export async function listCreators(guildId, guild = null, { db = pool } = {}) {
    const [rows] = await db.execute('SELECT * FROM temp_channel_config WHERE guild_id = ? ORDER BY creator_channel_id', [String(guildId)]);
    const me = guild?.members?.me;
    return rows.map((r) => {
        const may = me ? guild.channels?.cache?.get(String(r.category_id))?.permissionsFor?.(me) : null;
        return {
            channelId: String(r.creator_channel_id), categoryId: String(r.category_id), name: r.naming_template || DEFAULT_NAME, roleId: r.required_role_id ? String(r.required_role_id) : null,
            limit: Number(r.default_user_limit) || null, missing: may ? NEEDS.filter(([flag]) => !may.has(PermissionFlagsBits[flag])).map(([, name]) => name) : [],
        };
    });
}

/** guild: the bot's view of the server; null when it cannot be seen right now (then ids are only checked for their form). */
export function creatorFrom(input, guild = null) {
    const channelId = text(input?.creator_channel_id), categoryId = text(input?.category_id), roleId = text(input?.required_role_id), limit = text(input?.default_user_limit);
    const isA = (id, type) => ID.test(id) && (!guild || guild.channels.cache.get(id)?.type === type);
    if (!isA(channelId, ChannelType.GuildVoice)) return { error: 'choose a voice channel of this server as the creator channel' };
    if (!isA(categoryId, ChannelType.GuildCategory)) return { error: 'choose a category of this server for the new channels' };
    const everybody = !roleId || roleId === guild?.id;
    if (!everybody && (!ID.test(roleId) || (guild && !guild.roles.cache.has(roleId)))) return { error: 'choose a role of this server, or none' };
    if (limit && !(/^\d{1,2}$/.test(limit) && Number(limit) <= MAX_LIMIT)) return { error: `the limit is a number from 1 to ${MAX_LIMIT}, or empty for none` };
    return { creator: {
        channelId, categoryId, roleId: everybody ? null : roleId, limit: Number(limit) || null,
        name: text(input.naming_template).replace(/\s+/g, ' ').slice(0, 100) || DEFAULT_NAME,   // one line, and Discord's limit for a channel name
    } };
}

export async function saveCreator(guildId, { channelId, categoryId, name, roleId, limit }, { was = null, db = pool } = {}) {
    const guild = String(guildId), from = text(was);
    if (ID.test(from) && from !== channelId) {
        // Another channel makes the rooms from now on. One that does so already has settings of its own: they are not overwritten.
        const [[taken]] = await db.execute('SELECT 1 AS x FROM temp_channel_config WHERE guild_id = ? AND creator_channel_id = ?', [guild, channelId]);
        if (taken) return { error: 'that voice channel is a creator channel already: change it in its own entry' };
        const [moved] = await db.execute(
            `UPDATE temp_channel_config SET creator_channel_id = ?, category_id = ?, naming_template = ?, required_role_id = ?, default_user_limit = ?
              WHERE guild_id = ? AND creator_channel_id = ?`, [channelId, categoryId, name, roleId, limit, guild, from]);
        if (moved.affectedRows) return {};
    }
    await db.execute(
        `INSERT INTO temp_channel_config (guild_id, creator_channel_id, category_id, naming_template, required_role_id, default_user_limit) VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE category_id = VALUES(category_id), naming_template = VALUES(naming_template),
            required_role_id = VALUES(required_role_id), default_user_limit = VALUES(default_user_limit)`, [guild, channelId, categoryId, name, roleId, limit]);
    return {};
}

export function describeCreator({ channelId, categoryId, roleId, limit }, guild = null) {
    const name = (id) => guild?.channels?.cache?.get(id)?.name ?? id;
    return `${name(channelId)} makes channels in ${name(categoryId)}, ${roleId ? `for members with ${guild?.roles?.cache?.get(roleId)?.name ?? roleId}` : 'for everybody'}${limit ? `, up to ${limit} ${limit === 1 ? 'person' : 'people'} each` : ''}`;
}

export async function disableTempChannels(guildId, { creatorChannelId = null, db = pool } = {}) {
    const [res] = creatorChannelId
        ? await db.execute('DELETE FROM temp_channel_config WHERE guild_id = ? AND creator_channel_id = ?', [String(guildId), String(creatorChannelId)])
        : await db.execute('DELETE FROM temp_channel_config WHERE guild_id = ?', [String(guildId)]);
    return res?.affectedRows ?? 0;
}
