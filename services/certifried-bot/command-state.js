/*
 * What a chat command does on a channel, read from its saved rows: one rule for the chat bot and for every page that shows a
 * command. Pure: database rows in, plain values out. Tested in tests/command-state.test.js.
 *
 * A built-in command has a row in tokes_channel_commands only once the channel changed something about it. What was not chosen in
 * that row is NULL and means "as the command itself is" (tokes_global_command_config): switching !winner on says nothing about
 * who may use it, so it stays for moderators.
 *
 *   savedFlag(v)                          true / false, or null when nothing was chosen
 *   limitsOf(row, own)                    { modOnly, broadcasterOnly }   row: what was saved; own: the command's own row
 *   onByDefault(key), builtinOn(key, override)   without a row the older built-ins answer and the ready-made ones wait
 *   builtinState({ own, row, feats })     one built-in on one channel, as the bot treats it: { on, gameOff, name, aliases[] (every
 *                                         other name it answers to), ownAliases[] | null (the channel's list), cooldown, modOnly,
 *                                         broadcasterOnly, changed (more than on or off) }
 *   builtinList(owns, rows, features)     every built-in for a page: the state above with the texts and what its boxes hold. A
 *                                         game's commands are left out until the channel switches that game on.
 */
import { DEFAULT_KEYS, defaultByKey } from '../../core/stream-bot/channel-basics/defaults.js';
import { isGameSwitchedOff } from './game-switches.js';

export const savedFlag = (v) => (v === null || v === undefined ? null : Number(v) === 1);

export function limitsOf(row, own = null) {
    const pick = (k) => savedFlag(row?.[k]) ?? savedFlag(own?.[k]) ?? false;
    return { modOnly: pick('mod_only'), broadcasterOnly: pick('broadcaster_only') };
}

export const onByDefault = (key) => !DEFAULT_KEYS.has(key);

/** override: { enabled } from the channel's row, or nothing. A ready-made command needs an explicit "on". */
export function builtinOn(key, override) {
    if (!override) return onByDefault(key);
    return onByDefault(key) ? override.enabled !== false : override.enabled === true;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const parse = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
function names(v) {
    const a = parse(v);
    return Array.isArray(a) ? a.map((x) => String(x).toLowerCase()).filter(Boolean) : null;
}

/** own: the tokes_global_command_config row; row: the tokes_channel_commands row, or null; feats: the channel's features_enabled. */
export function builtinState({ own, row = null, feats = null }) {
    const key = own.command_key;
    const gameOff = isGameSwitchedOff(feats, key);
    const theirs = names(own.default_aliases) || [];
    const mine = names(row?.custom_aliases);
    const readyMade = DEFAULT_KEYS.has(key);
    const name = String(row?.custom_name || key).toLowerCase();
    // A renamed command gives up its old names; a ready-made one uses only its own list once it has one; the others add to theirs.
    const aliases = row?.custom_name ? mine || [] : readyMade ? mine || theirs : [...theirs, ...(mine || [])];
    const limits = limitsOf(row, own);
    const changed = !!row && (name !== key || (!!mine && !same(mine, readyMade ? theirs : [])) || !!String(row.custom_response || '').trim()
        || row.cooldown_override != null || !!row.cmd_options || !same(limits, limitsOf(null, own)));
    return {
        on: !gameOff && builtinOn(key, row ? { enabled: Number(row.is_enabled) === 1 } : null), gameOff, name,
        aliases: [...new Set(aliases)].filter((a) => a !== name), ownAliases: mine, cooldown: Number(row?.cooldown_override ?? own.cooldown_default ?? 5), ...limits, changed,
    };
}

export function builtinList(owns, rows, features) {
    const feats = parse(features);
    const mine = new Map(rows.map((r) => [r.command_key, r]));
    return owns.map((own) => {
        const row = mine.get(own.command_key) || null;
        const readyMade = defaultByKey(own.command_key);
        const s = builtinState({ own, row, feats });
        return { key: own.command_key, description: own.description || own.category || '', category: own.category || '', ...s,
            aliasBox: readyMade ? s.aliases : s.ownAliases || [], cooldownSet: row?.cooldown_override ?? null, cooldownDefault: own.cooldown_default ?? 5,
            reply: readyMade ? row?.custom_response || '' : null, defaultReply: readyMade?.reply || null };   // only ready-made ones use a reply of yours
    }).filter((c) => !c.gameOff);
}

export default { savedFlag, limitsOf, onByDefault, builtinOn, builtinState, builtinList };
