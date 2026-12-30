/*
 * Channel bot custom commands: one write path (Wave H, gaps #44 and #45). Studio Web, chat (!addcmd …), the developer API, packs
 * and Studio's AI tools all add, edit and delete commands here, in tokes_custom_commands, the same table the Kick/Twitch channel
 * pages and the command registry use. There is no other command store. Every change is written to the activity log (#54).
 *
 *   commandChannelsForProfile(db, profileId) → [{ id, platform, channelId, name }]   tokes_channels rows of the profile's Twitch/Kick
 *   profileForChannelRow(db, channelRowId) → stream bot profile id or null
 *   listCustomCommands(db, channelRowId) → [{ id, name, response, cooldown, modOnly, broadcasterOnly, enabled, options, uses, importedFrom? }]
 *   addCustomCommand(db, channelRowId, { name, response, cooldown?, modOnly?, broadcasterOnly?, options?, enabled? }, ctx) → { ok, error?, id? }
 *   editCustomCommand(db, channelRowId, name, { response?, cooldown?, modOnly?, broadcasterOnly?, options? }, ctx) → { ok, error? }
 *   deleteCustomCommand(db, channelRowId, name, ctx) → { ok, error? }
 *   setCustomCommandEnabled(db, channelRowId, name, on, ctx) → { ok, error? }
 *   saveBuiltin(db, channelRowId, key, columns)                               a built-in command's row on a channel (every page saves it here)
 *   setBuiltinOptions(db, channelRowId, key, options, ctx) → { ok, error? }    #45 options on a built-in command
 *   sweepExpired(db, now) → { off, deleted }                                  commands past their end date
 *   ctx = { profileId?, actor?, moderator? } (actor: { kind, id, name }; when absent the request's actor from the AsyncLocalStorage
 *         is used; moderator: a moderator typed it in chat, who may not change a command that is only for the streamer)
 *
 * Chat side (#44): parseChatEdit(word, args) and runChatEdit(...) — !addcmd, !editcmd, !delcmd, !cmd on|off. Off until the streamer
 * switches it on (tokes_channels.features_enabled.chat_cmd_edit: 'off' | 'mods' | 'broadcaster'); mods only once on.
 * Validation never throws; a database error is returned as { ok: false, error }. Tested in tests/wave-h-commands.test.js.
 */
import { validateCommandName, validateCommandResponse, validateCooldown } from '../../utils/input-validation.js';
import { cleanOptions, parseOptions, optionsText, describeOptions } from './command-options.js';
import { invalidateChannelCache } from './command-registry.js';
import { onByDefault } from './command-state.js';
import { recordActivity } from '../../core/stream-bot/activity/log.js';

export const EDIT_WORDS = Object.freeze(['addcmd', 'editcmd', 'delcmd', 'cmd']);
export const RESERVED = Object.freeze(new Set([...EDIT_WORDS, 'commands', 'join']));
export const CHAT_EDIT_MODES = Object.freeze(['off', 'mods', 'broadcaster']);
const MAX_PER_CHANNEL = 300;

const parse = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v) || {}; } catch { return {}; } };
const nameOf = (n) => String(n ?? '').trim().replace(/^!+/, '').toLowerCase();

export async function commandChannelsForProfile(db, profileId) {
    const [rows] = await db.query(`SELECT t.id, t.platform, t.channel_id, t.channel_name FROM stream_bot_channels c
        JOIN tokes_channels t ON t.platform = c.platform AND t.channel_id = c.platform_user_id
        WHERE c.profile_id = ? AND c.platform IN ('twitch', 'kick') ORDER BY t.platform, t.id`, [Number(profileId)]);
    return rows.map((r) => ({ id: Number(r.id), platform: r.platform, channelId: String(r.channel_id), name: r.channel_name }));
}

export async function profileForChannelRow(db, channelRowId) {
    try {
        const [rows] = await db.query(`SELECT c.profile_id FROM tokes_channels t JOIN stream_bot_channels c ON c.platform = t.platform AND c.platform_user_id = t.channel_id
            WHERE t.id = ? LIMIT 1`, [Number(channelRowId)]);
        return rows[0] ? Number(rows[0].profile_id) : null;
    } catch { return null; }
}

const view = (r) => ({ id: Number(r.id), name: r.command_name, response: r.response, cooldown: Number(r.cooldown ?? 5), modOnly: Number(r.mod_only) === 1, broadcasterOnly: Number(r.broadcaster_only) === 1,
    enabled: Number(r.is_enabled) === 1, options: parseOptions(r.cmd_options), uses: Number(r.use_count || 0),
    importedFrom: /^Imported from (.+)$/.exec(String(r.created_by || ''))?.[1] || null });

export async function listCustomCommands(db, channelRowId) {
    const [rows] = await db.query('SELECT id, command_name, response, cooldown, mod_only, broadcaster_only, is_enabled, use_count, cmd_options, created_by FROM tokes_custom_commands WHERE channel_id = ? ORDER BY command_name', [Number(channelRowId)]);
    return rows.map(view);
}

async function rowByName(db, channelRowId, name) {
    const [rows] = await db.query('SELECT id, command_name, response, cooldown, mod_only, broadcaster_only, is_enabled, use_count, cmd_options FROM tokes_custom_commands WHERE channel_id = ? AND command_name = ?', [Number(channelRowId), name]);
    return rows[0] || null;
}

async function logIt(db, channelRowId, ctx, action, target, before, after) {
    const profileId = ctx?.profileId || await profileForChannelRow(db, channelRowId);
    if (profileId) await recordActivity({ profileId, actor: ctx?.actor || null, area: 'commands', action, target: `!${target}`, before, after });
}
/** From chat, a moderator cannot open up, change or remove a command that is the streamer's alone. */
const notTheirs = (row, ctx) => (ctx?.moderator && Number(row.broadcaster_only) === 1 ? { ok: false, error: `!${row.command_name} is only for the streamer, so only the streamer can change it.` } : null);
const snap = (v) => (v ? { response: v.response, cooldown: v.cooldown, modOnly: v.modOnly, broadcasterOnly: v.broadcasterOnly, enabled: v.enabled, options: describeOptions(v.options) || 'none' } : undefined);

function checkOptions(input) {
    if (input === undefined) return { ok: true, keep: true };
    if (input === null) return { ok: true, value: null };
    const v = cleanOptions(input);
    return v.ok ? { ok: true, value: v.value } : { ok: false, error: v.errors[0] };
}

export async function addCustomCommand(db, channelRowId, { name, response, cooldown, modOnly = false, broadcasterOnly = false, options, enabled = true } = {}, ctx = {}) {
    try {
        const n = validateCommandName(nameOf(name));
        if (!n.valid) return { ok: false, error: n.error };
        if (RESERVED.has(n.value)) return { ok: false, error: `!${n.value} is kept for CertiFried.` };
        const r = validateCommandResponse(response);
        if (!r.valid) return { ok: false, error: r.error };
        const cd = validateCooldown(cooldown);
        if (!cd.valid) return { ok: false, error: cd.error };
        const o = checkOptions(options);
        if (!o.ok) return o;
        const [[builtin]] = await db.query('SELECT command_key FROM tokes_global_command_config WHERE command_key = ?', [n.value]);
        if (builtin) return { ok: false, error: `!${n.value} is a built-in command.` };
        const [[count]] = await db.query('SELECT COUNT(*) AS n FROM tokes_custom_commands WHERE channel_id = ?', [Number(channelRowId)]);
        if (Number(count?.n || 0) >= MAX_PER_CHANNEL) return { ok: false, error: `A channel can have ${MAX_PER_CHANNEL} commands.` };
        if (await rowByName(db, channelRowId, n.value)) return { ok: false, error: `!${n.value} already exists.` };
        const by = ctx?.actor?.name || ctx?.actor?.kind || 'owner';
        const [res] = await db.query(`INSERT INTO tokes_custom_commands (channel_id, command_name, response, cooldown, mod_only, is_enabled, created_by, cmd_options, broadcaster_only)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [Number(channelRowId), n.value, r.value, cd.value, modOnly ? 1 : 0, enabled ? 1 : 0, String(by).slice(0, 64), o.keep ? null : optionsText(o.value), broadcasterOnly ? 1 : 0]);
        invalidateChannelCache(Number(channelRowId));
        await logIt(db, channelRowId, ctx, 'add', n.value, undefined, snap({ response: r.value, cooldown: cd.value, modOnly: !!modOnly, broadcasterOnly: !!broadcasterOnly, enabled: !!enabled, options: o.value ? parseOptions(o.value) : null }));
        return { ok: true, id: Number(res.insertId), name: n.value };
    } catch (err) {
        if (err?.code === 'ER_DUP_ENTRY') return { ok: false, error: 'That command already exists.' };
        return { ok: false, error: 'The command could not be saved. Try again.' };
    }
}

export async function editCustomCommand(db, channelRowId, name, patch = {}, ctx = {}) {
    try {
        const row = await rowByName(db, channelRowId, nameOf(name));
        if (!row) return { ok: false, error: `There is no !${nameOf(name)} here.` };
        const refused = notTheirs(row, ctx);
        if (refused) return refused;
        const before = view(row);
        const sets = []; const params = [];
        if (patch.response !== undefined) {
            const r = validateCommandResponse(patch.response);
            if (!r.valid) return { ok: false, error: r.error };
            sets.push('response = ?'); params.push(r.value);
        }
        if (patch.cooldown !== undefined) {
            const cd = validateCooldown(patch.cooldown);
            if (!cd.valid) return { ok: false, error: cd.error };
            sets.push('cooldown = ?'); params.push(cd.value);
        }
        if (patch.modOnly !== undefined) { sets.push('mod_only = ?'); params.push(patch.modOnly ? 1 : 0); }
        if (patch.broadcasterOnly !== undefined) { sets.push('broadcaster_only = ?'); params.push(patch.broadcasterOnly ? 1 : 0); }
        if (patch.enabled !== undefined) { sets.push('is_enabled = ?'); params.push(patch.enabled ? 1 : 0); }
        if (patch.options !== undefined) {
            // A chat edit passes only the options it names: merge them over what is saved.
            const merged = patch.options === null ? null : { ...before.options, ...patch.options, crowd: { ...before.options.crowd, ...(patch.options.crowd || {}) } };
            const o = checkOptions(merged);
            if (!o.ok) return o;
            sets.push('cmd_options = ?'); params.push(optionsText(o.value));
        }
        if (!sets.length) return { ok: false, error: 'Nothing to change.' };
        await db.query(`UPDATE tokes_custom_commands SET ${sets.join(', ')} WHERE id = ?`, [...params, row.id]);
        invalidateChannelCache(Number(channelRowId));
        const after = view(await rowByName(db, channelRowId, row.command_name) || row);
        await logIt(db, channelRowId, ctx, 'edit', row.command_name, snap(before), snap(after));
        return { ok: true, name: row.command_name, command: after };
    } catch {
        return { ok: false, error: 'The command could not be saved. Try again.' };
    }
}

export async function deleteCustomCommand(db, channelRowId, name, ctx = {}) {
    try {
        const row = await rowByName(db, channelRowId, nameOf(name));
        if (!row) return { ok: false, error: `There is no !${nameOf(name)} here.` };
        const refused = notTheirs(row, ctx);
        if (refused) return refused;
        await db.query('DELETE FROM tokes_custom_commands WHERE id = ?', [row.id]);
        invalidateChannelCache(Number(channelRowId));
        await logIt(db, channelRowId, ctx, 'delete', row.command_name, snap(view(row)), undefined);
        return { ok: true, name: row.command_name };
    } catch {
        return { ok: false, error: 'The command could not be deleted. Try again.' };
    }
}

export async function setCustomCommandEnabled(db, channelRowId, name, on, ctx = {}) {
    try {
        const row = await rowByName(db, channelRowId, nameOf(name));
        if (!row) return { ok: false, error: `There is no !${nameOf(name)} here.` };
        const refused = notTheirs(row, ctx);
        if (refused) return refused;
        await db.query('UPDATE tokes_custom_commands SET is_enabled = ? WHERE id = ?', [on ? 1 : 0, row.id]);
        invalidateChannelCache(Number(channelRowId));
        await logIt(db, channelRowId, ctx, on ? 'on' : 'off', row.command_name, { enabled: Number(row.is_enabled) === 1 }, { enabled: !!on });
        return { ok: true, name: row.command_name };
    } catch {
        return { ok: false, error: 'The command could not be changed. Try again.' };
    }
}

const BUILTIN_COLUMNS = Object.freeze(['custom_name', 'is_enabled', 'custom_aliases', 'custom_response', 'cooldown_override', 'mod_only', 'broadcaster_only', 'cmd_options']);
/**
 * Save something about a built-in command on a channel: only the columns given change. The first save makes the channel's row, and
 * what was not chosen in it stays not chosen (command-state.js): on or off as without a row, and nobody new may use the command.
 */
export async function saveBuiltin(db, channelRowId, key, columns) {
    const given = Object.fromEntries(BUILTIN_COLUMNS.filter((c) => columns[c] !== undefined).map((c) => [c, columns[c]]));
    if (!Object.keys(given).length) return;
    const row = { is_enabled: onByDefault(key) ? 1 : 0, mod_only: null, broadcaster_only: null, ...given };
    const cols = BUILTIN_COLUMNS.filter((c) => c in row);
    await db.query(`INSERT INTO tokes_channel_commands (channel_id, command_key, ${cols.join(', ')}) VALUES (?, ?, ${cols.map(() => '?').join(', ')})
        ON DUPLICATE KEY UPDATE ${Object.keys(given).map((c) => `${c} = VALUES(${c})`).join(', ')}`, [Number(channelRowId), key, ...cols.map((c) => row[c])]);
    invalidateChannelCache(Number(channelRowId));
}

/** #45 options on a built-in command (a tokes_channel_commands override row). */
export async function setBuiltinOptions(db, channelRowId, key, options, ctx = {}) {
    try {
        const k = nameOf(key);
        const [[g]] = await db.query('SELECT command_key FROM tokes_global_command_config WHERE command_key = ?', [k]);
        if (!g) return { ok: false, error: 'That is not a built-in command.' };
        const o = checkOptions(options);
        if (!o.ok) return o;
        const [[cur]] = await db.query('SELECT cmd_options FROM tokes_channel_commands WHERE channel_id = ? AND command_key = ?', [Number(channelRowId), k]);
        await saveBuiltin(db, channelRowId, k, { cmd_options: optionsText(o.value) });
        await logIt(db, channelRowId, ctx, 'edit', k, { options: describeOptions(parseOptions(cur?.cmd_options)) || 'none' }, { options: describeOptions(o.value ? parseOptions(o.value) : null) || 'none' });
        return { ok: true };
    } catch {
        return { ok: false, error: 'The options could not be saved. Try again.' };
    }
}

/** Commands past their end date: switched off, or deleted when asked. Logged as CertiFried's own change. */
export async function sweepExpired(db, now = Date.now()) {
    const out = { off: 0, deleted: 0 };
    const [rows] = await db.query("SELECT id, channel_id, command_name, response, cooldown, mod_only, broadcaster_only, is_enabled, use_count, cmd_options FROM tokes_custom_commands WHERE cmd_options LIKE '%expiresAt%' LIMIT 2000");
    for (const r of rows) {
        const o = parseOptions(r.cmd_options);
        if (!o.expiresAt || Date.parse(o.expiresAt) > now) continue;
        const ctx = { actor: { kind: 'system', name: 'End date reached' } };
        if (o.onExpiry === 'delete') { if ((await deleteCustomCommand(db, r.channel_id, r.command_name, ctx)).ok) out.deleted += 1; }
        else if (Number(r.is_enabled) === 1) {
            // Off, and the end date cleared so a streamer who switches it back on is not switched off again at once.
            await db.query('UPDATE tokes_custom_commands SET is_enabled = 0, cmd_options = ? WHERE id = ?', [optionsText(cleanOptions({ ...o, expiresAt: null }, { now }).value), r.id]);
            invalidateChannelCache(Number(r.channel_id));
            await logIt(db, r.channel_id, ctx, 'off', r.command_name, { enabled: true }, { enabled: false });
            out.off += 1;
        }
    }
    // A built-in command past its end date goes off; there is nothing to delete.
    const [builtins] = await db.query("SELECT channel_id, command_key, cmd_options FROM tokes_channel_commands WHERE is_enabled = 1 AND cmd_options LIKE '%expiresAt%' LIMIT 2000");
    for (const r of builtins) {
        const o = parseOptions(r.cmd_options);
        if (!o.expiresAt || Date.parse(o.expiresAt) > now) continue;
        await saveBuiltin(db, r.channel_id, r.command_key, { is_enabled: 0, cmd_options: optionsText(cleanOptions({ ...o, expiresAt: null }, { now }).value) });
        await logIt(db, r.channel_id, { actor: { kind: 'system', name: 'End date reached' } }, 'off', r.command_key, { enabled: true }, { enabled: false });
        out.off += 1;
    }
    return out;
}

// ── chat side (#44) ──────────────────────────────────────────────────────────────────────────────────────────────────────
const FLAG = /^-{0,2}(cd|cooldown|role|for|reply|when|expires|ends|crowd)=(\S+)$/i;

/** Parse the flags at the front of the words; returns { flags, rest } or { error }. */
export function parseFlags(words) {
    const flags = {};
    let i = 0;
    for (; i < words.length; i++) {
        const m = String(words[i]).match(FLAG);
        if (!m) break;
        const k = m[1].toLowerCase(); const v = m[2].toLowerCase();
        if (k === 'cd' || k === 'cooldown') {
            if (!/^\d{1,4}$/.test(v)) return { error: 'cd= takes seconds, such as cd=30.' };
            flags.cooldown = Number(v);
        } else if (k === 'role' || k === 'for') {
            if (['mod', 'mods', 'moderator', 'moderators'].includes(v)) flags.modOnly = true;
            else if (['everyone', 'all', 'anyone'].includes(v)) flags.modOnly = false;
            else if (['me', 'streamer', 'broadcaster'].includes(v)) flags.broadcasterOnly = true;
            else return { error: 'role= is mods, me (only the streamer) or everyone.' };
        } else if (k === 'reply') {
            const map = { plain: 'plain', normal: 'plain', reply: 'reply', thread: 'reply', mention: 'mention', at: 'mention', whisper: 'whisper' };
            if (!map[v]) return { error: 'reply= is plain, reply, mention or whisper.' };
            (flags.options ||= {}).reply = map[v];
        } else if (k === 'when') {
            const map = { live: 'live', online: 'live', offline: 'offline', any: 'any', always: 'any' };
            if (!map[v]) return { error: 'when= is live, offline or always.' };
            (flags.options ||= {}).when = map[v];
        } else if (k === 'expires' || k === 'ends') {
            if (['off', 'never', 'none'].includes(v)) (flags.options ||= {}).expiresAt = null;
            else {
                const d = v.match(/^(\d{1,3})d$/);
                const at = d ? Date.now() + Number(d[1]) * 86_400_000 : Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T23:59:59Z` : v);
                if (!Number.isFinite(at)) return { error: 'expires= is a date (2026-12-31), a number of days (7d) or off.' };
                (flags.options ||= {}).expiresAt = new Date(at).toISOString();
            }
        } else if (k === 'crowd') {
            if (['off', '0'].includes(v)) (flags.options ||= {}).crowd = { count: 0, seconds: 60 };
            else {
                const c = v.match(/^(\d{1,2})(?:\/(\d{1,3}))?$/);
                if (!c) return { error: 'crowd= is viewers/seconds, such as crowd=5/60, or off.' };
                (flags.options ||= {}).crowd = { count: Number(c[1]), seconds: Number(c[2] || 60) };
            }
        }
    }
    return { flags, rest: words.slice(i) };
}

/**
 * One chat word and its arguments → an edit, or { error } with the line to answer.
 *   !addcmd !name [flags] reply        !editcmd !name [flags] [new reply]        !delcmd !name        !cmd on|off !name
 */
export function parseChatEdit(word, args = []) {
    const w = String(word || '').toLowerCase();
    const a = (args || []).map(String).filter((x) => x.length);
    if (w === 'cmd') {
        let [x, y] = a;
        if (['on', 'off'].includes(String(y).toLowerCase())) [x, y] = [y, x];
        const on = String(x || '').toLowerCase();
        if (!['on', 'off'].includes(on) || !y) return { error: 'Use !cmd on !name or !cmd off !name.' };
        return { op: on, name: nameOf(y) };
    }
    if (!EDIT_WORDS.includes(w)) return null;
    const name = nameOf(a[0]);
    if (!name) return { error: w === 'delcmd' ? 'Use !delcmd !name.' : `Use !${w} !name ${w === 'addcmd' ? '[cd=30 role=mods] reply' : '[cd=30 role=mods] [new reply]'}.` };
    if (w === 'delcmd') return { op: 'delete', name };
    const f = parseFlags(a.slice(1));
    if (f.error) return { error: f.error };
    const response = f.rest.join(' ').trim();
    if (w === 'addcmd') {
        if (!response) return { error: `Add the reply after the name: !addcmd !${name} your text.` };
        return { op: 'add', name, response, ...f.flags };
    }
    if (!response && !Object.keys(f.flags).length) return { error: `Say what to change: !editcmd !${name} new reply, or a flag such as cd=30.` };
    return { op: 'edit', name, ...(response ? { response } : {}), ...f.flags };
}

/** Who may edit commands from chat in this channel. */
export function chatEditAllowed(features, { isBroadcaster, isMod }) {
    const mode = CHAT_EDIT_MODES.includes(features?.chat_cmd_edit) ? features.chat_cmd_edit : 'off';
    if (mode === 'off') return { allowed: false, mode };
    if (isBroadcaster) return { allowed: true, mode };
    return { allowed: mode === 'mods' && !!isMod, mode };
}

/**
 * Run a chat edit. ctx: { db, channelRowId, features, platform, userId, username, isBroadcaster, isMod }. → the line to answer, or
 * null to stay quiet (the feature is off, or the viewer may not edit: nothing is said, so viewers cannot probe it).
 */
export async function runChatEdit(word, args, ctx) {
    const w = String(word || '').toLowerCase();
    if (!EDIT_WORDS.includes(w)) return null;
    const allowed = chatEditAllowed(ctx.features, ctx);
    if (!allowed.allowed) return null;
    const e = parseChatEdit(w, args);
    if (!e) return null;
    if (e.error) return `@${ctx.username} ${e.error}`;
    const actx = { profileId: ctx.profileId || null, actor: { kind: 'chat', id: `${ctx.platform}:${ctx.userId}`, name: ctx.username }, moderator: !ctx.isBroadcaster };
    const db = ctx.db;
    let r;
    if (e.op === 'add') r = await addCustomCommand(db, ctx.channelRowId, { name: e.name, response: e.response, cooldown: e.cooldown, modOnly: !!e.modOnly, broadcasterOnly: !!e.broadcasterOnly, options: e.options }, actx);
    else if (e.op === 'edit') {
        const patch = {};
        for (const k of ['response', 'cooldown', 'options']) if (e[k] !== undefined) patch[k] = e[k];
        if (e.modOnly !== undefined || e.broadcasterOnly) Object.assign(patch, { modOnly: !!e.modOnly && !e.broadcasterOnly, broadcasterOnly: !!e.broadcasterOnly });
        r = await editCustomCommand(db, ctx.channelRowId, e.name, patch, actx);
    } else if (e.op === 'delete') r = await deleteCustomCommand(db, ctx.channelRowId, e.name, actx);
    else r = await setCustomCommandEnabled(db, ctx.channelRowId, e.name, e.op === 'on', actx);
    if (!r.ok) return `@${ctx.username} ${r.error}`;
    const said = { add: 'added', edit: 'changed', delete: 'deleted', on: 'switched on', off: 'switched off' }[e.op];
    const extra = e.op === 'edit' && r.command ? describeOptions(r.command.options) : '';
    return `@${ctx.username} !${r.name || e.name} ${said}${extra ? ` (${extra})` : ''}.`;
}

export default { commandChannelsForProfile, profileForChannelRow, listCustomCommands, addCustomCommand, editCustomCommand, deleteCustomCommand, setCustomCommandEnabled,
    saveBuiltin, setBuiltinOptions, sweepExpired, parseChatEdit, parseFlags, runChatEdit, chatEditAllowed, EDIT_WORDS, CHAT_EDIT_MODES };
