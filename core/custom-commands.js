/**
 * Custom commands — the store and the rules behind the dashboard's Custom Commands page
 * (dashboard/routes/api/features/custom-commands.js), `/cc` (commands/admin/cc.js) and `/manage commands`
 * (commands/community/manage-commands-handler.js). All three check and write through save() below.
 *
 * core/custom-command-handler.js runs them from chat (`!name`) and fills in the template variables
 * ({user.name}, {choice:a|b}, {api:https://…} …, core/custom-command-vars.js). A reply is in `response`, a role
 * command's role in `action_content`. Every write clears the handler's lookup cache so the change applies at once.
 *
 * Until 2026-11-18 this file held a second {{…}} template engine and read columns the table never
 * had, so every /cc subcommand failed with "Unknown column 'name'" (register H-300).
 */
import pool from '../utils/db.js';
import { invalidateCommandCache } from './custom-command-handler.js';
import { validateTemplate, MESSAGE_MAX } from './custom-command-vars.js';
import { isReservedName, resolve as resolveChatPath } from './universal-commands.js';
import { getCommand } from './prefix-command-registry.js';
import { powerWarning, refuseNewRewards } from './reward-roles.js';

export const NAME_MAX = 30;
export const NAME_RE = /^[a-z0-9_-]{1,30}$/;
export const RESPONSE_MAX = MESSAGE_MAX; // one Discord message
export const MAX_LIMIT_IDS = 25; // roles or channels a command can be limited to
const ACTION_TYPES = ['reply', 'add_role', 'remove_role'];
const ID_RE = /^\d{17,20}$/;

export function normaliseName(name) {
    return String(name ?? '').toLowerCase().trim();
}

/**
 * The dashboard's name rule. A name that is already a built-in command or shortcut is refused,
 * because the chat bridge checks custom commands last and such a command would never fire.
 * @param opts.currentName skip the built-in check when an existing command keeps its name.
 * @returns {{ name: string } | { error: string }}
 */
export function checkName(name, { currentName = null } = {}) {
    const clean = normaliseName(name);
    if (!NAME_RE.test(clean)) {
        return { error: `Name must be 1–${NAME_MAX} characters: letters, numbers, - or _ (no prefix symbol).` };
    }
    // resolveChatPath: a bare word chat already answers (e.g. "welcome" runs /manage welcome) shadows it too (H-805).
    if (clean !== currentName && (getCommand(clean) || isReservedName(clean) || resolveChatPath([clean])?.path)) {
        return { error: `"${clean}" is already a built-in command or shortcut — pick another name.` };
    }
    return { name: clean };
}

/** What a reply would do and what is wrong with it, without running it (core/custom-command-vars.js validateTemplate). */
export function checkResponse(text) {
    return validateTemplate(text, { useCount: true });
}

export async function list(guildId) {
    const [rows] = await pool.execute(
        `SELECT id, command_name, action_type, action_content, required_roles, allowed_channels, use_count, last_used_at
           FROM custom_commands WHERE guild_id = ? ORDER BY command_name`, [String(guildId)]);
    return rows;
}

export async function get(guildId, name) {
    const [[row]] = await pool.execute(
        'SELECT * FROM custom_commands WHERE guild_id = ? AND command_name = ?', [String(guildId), normaliseName(name)]);
    return row || null;
}

/** Names starting with `typed`, for autocomplete. */
export async function namesLike(guildId, typed, limit = 25) {
    const prefix = normaliseName(typed).replace(/[\\%_]/g, (c) => `\\${c}`);
    const [rows] = await pool.execute(
        `SELECT command_name FROM custom_commands WHERE guild_id = ? AND command_name LIKE ?
          ORDER BY command_name LIMIT ${Math.max(1, Math.min(25, Number(limit) || 25))}`,
        [String(guildId), `${prefix}%`]);
    return rows.map(r => r.command_name);
}

/** A limit list as it is stored: clean ids as JSON, null for "no limit". */
function storedIds(ids) {
    return ids.length ? JSON.stringify(ids) : null;
}

/**
 * Create a command, or change the one in `current` (its custom_commands row). Roles and channels the server does
 * not have are dropped from the limits; a role command's role must be one the bot can give. A limit left out of
 * `input` keeps what `current` has.
 * @param input { command_name, action_type, response?, action_content?, required_roles?, allowed_channels? }
 * @param opts.guild the live server, when the bot is connected to it
 * @param opts.by who saves it (user id): a role command's role has to be one they could give themselves (core/reward-roles.js)
 * @returns {Promise<{ name, created, required_roles, allowed_channels, warnings } | { error: string, taken?: true }>}
 */
export async function save(guildId, input, { guild = null, current = null, by = null } = {}) {
    const gid = String(guildId);
    const checked = checkName(input.command_name, { currentName: current?.command_name ?? null });
    if (checked.error) return checked;
    const { name } = checked;

    const action = input.action_type;
    if (!ACTION_TYPES.includes(action)) return { error: `action_type must be one of: ${ACTION_TYPES.join(', ')}.` };
    const isReply = action === 'reply';
    const response = isReply ? String(input.response ?? '') : '';
    const roleId = isReply ? null : String(input.action_content ?? '');
    if (isReply) {
        if (!response.trim()) return { error: 'A reply command needs a response.' };
        if (response.length > RESPONSE_MAX) return { error: `Response must be under ${RESPONSE_MAX} characters.` };
    } else if (!ID_RE.test(roleId)) {
        return { error: 'Pick a role for this command.' };
    }

    const idList = (given, stored) => (given === undefined ? parseIds(stored)
        : [...new Set((Array.isArray(given) ? given : []).map(String))]).filter(id => ID_RE.test(id));
    let roles = idList(input.required_roles, current?.required_roles);
    let channels = idList(input.allowed_channels, current?.allowed_channels);
    if (roles.length > MAX_LIMIT_IDS || channels.length > MAX_LIMIT_IDS) {
        return { error: `Pick at most ${MAX_LIMIT_IDS} roles and ${MAX_LIMIT_IDS} channels.` };
    }
    let power = '';
    if (guild) {
        roles = roles.filter(id => guild.roles.cache.has(id) && id !== gid);
        channels = channels.filter(id => guild.channels.cache.has(id));
        if (!isReply) {
            const role = guild.roles.cache.get(roleId);
            if (!role || role.id === gid) return { error: 'That role is not in this server.' };
            if (role.managed || !role.editable) {
                return { error: `The bot cannot give or take @${role.name}: it is above the bot's highest role, or managed by an integration.` };
            }
            // The role that is set stays. One with staff permissions is asked about again with other limits: without them everybody gets it.
            const was = current && current.action_type !== 'reply' ? current.action_content : null;
            const limits = (r, c) => JSON.stringify([[...r].sort(), [...c].sort()]);
            const anew = !!was && limits(roles, channels) !== limits(parseIds(current.required_roles), parseIds(current.allowed_channels));
            const no = await refuseNewRewards(guild, by, { role: roleId }, { role: was }, { anew: anew || (!!was && action !== current.action_type) });
            if (no) return { error: no };
            power = powerWarning(role);
        }
    }
    if (name !== current?.command_name && await get(gid, name)) return { error: `\`${name}\` already exists.`, taken: true };

    const values = [name, response, action, roleId, storedIds(roles), storedIds(channels)];
    if (current) {
        await pool.execute(
            `UPDATE custom_commands SET command_name = ?, response = ?, action_type = ?, action_content = ?,
                    required_roles = ?, allowed_channels = ?
              WHERE id = ? AND guild_id = ?`, [...values, current.id, gid]);
        invalidateCommandCache(gid, current.command_name);
    } else {
        await pool.execute(
            `INSERT INTO custom_commands (command_name, response, action_type, action_content, required_roles, allowed_channels, guild_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`, [...values, gid]);
    }
    invalidateCommandCache(gid, name);
    return {
        name, created: !current, required_roles: roles, allowed_channels: channels,
        warnings: isReply ? checkResponse(response).warnings : [power].filter(Boolean),
    };
}

/**
 * Create a reply command, or replace an existing command's response. Replacing a role command
 * turns it into a reply command; its required roles and allowed channels are kept.
 */
export async function saveReply(guildId, name, response) {
    const current = await get(guildId, name);
    return save(guildId, { command_name: name, action_type: 'reply', response }, { current });
}

export async function remove(guildId, name) {
    const clean = normaliseName(name);
    const [res] = await pool.execute(
        'DELETE FROM custom_commands WHERE guild_id = ? AND command_name = ?', [String(guildId), clean]);
    if (res.affectedRows > 0) invalidateCommandCache(guildId, clean);
    return res.affectedRows > 0;
}

export function parseIds(value) {
    try {
        const ids = value ? JSON.parse(value) : [];
        return Array.isArray(ids) ? ids.map(String) : [];
    } catch { return []; }
}

export default { NAME_MAX, NAME_RE, RESPONSE_MAX, MAX_LIMIT_IDS, normaliseName, checkName, checkResponse, list, get, namesLike, save, saveReply, remove, parseIds };
