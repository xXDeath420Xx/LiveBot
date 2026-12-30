/*
 * The channel bot's tables in memory: tokes_channels, tokes_channel_commands, tokes_custom_commands and
 * tokes_global_command_config, with the column defaults of the real ones (a row that does not say who may use a command says 0,
 * "everybody", there). Answers the SQL the bot, the command pages and the public page send; anything else comes back empty.
 *
 *   chatBotTables({ channel, custom, overrides }) → { query, execute, channels, overrides, custom, globals, asked }
 */
import { DEFAULT_COMMANDS } from '../../core/stream-bot/channel-basics/defaults.js';

const GAMES = { lit: 'tokes', spark: 'spark', sesh: 'sessions', strain: 'strains', trivia: 'trivia' };
export const GLOBALS = Object.freeze([
    ...DEFAULT_COMMANDS.map((d) => ({ command_key: d.key, default_aliases: JSON.stringify(d.aliases), default_response: null, category: d.category, description: d.description, cooldown_default: d.cooldown, mod_only: d.modOnly ? 1 : 0, broadcaster_only: 0 })),
    { command_key: 'so', default_aliases: '["shoutout"]', default_response: null, category: '', description: 'Shout out another streamer', cooldown_default: 10, mod_only: 1, broadcaster_only: 0 },
    { command_key: 'source', default_aliases: '["sourcecode"]', default_response: null, category: 'utility', description: 'Where the code is', cooldown_default: 30, mod_only: 0, broadcaster_only: 0 },
    { command_key: 'tokes', default_aliases: '["tokes", "help", "commands"]', default_response: null, category: 'utility', description: 'Help', cooldown_default: 5, mod_only: 0, broadcaster_only: 0 },
    ...Object.keys(GAMES).map((k) => ({ command_key: k, default_aliases: JSON.stringify([k]), default_response: null, category: 'fun', description: k, cooldown_default: 5, mod_only: 0, broadcaster_only: 0 })),
]);

export const OVERRIDE_DEFAULTS = Object.freeze({ custom_name: null, is_enabled: 1, custom_aliases: null, custom_response: null, cooldown_override: null, mod_only: 0, broadcaster_only: 0, cmd_options: null });

/** Run an "INSERT INTO t (a, b) VALUES (?, 1) ON DUPLICATE KEY UPDATE a = VALUES(a), b = 1" on `rows` (the key: `keys`). */
export function upsert(rows, sql, params, { keys, defaults }) {
    const m = /\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)(?:\s*ON DUPLICATE KEY UPDATE\s+([\s\S]+))?/i.exec(sql);
    const p = [...params];
    const value = (v) => (v === '?' ? p.shift() : v === 'NULL' ? null : Number(v));
    const given = Object.fromEntries(m[1].split(',').map((c) => c.trim()).map((c, i) => [c, m[2].split(',')[i].trim()]).map(([c, v]) => [c, value(v)]));
    const old = rows.find((r) => keys.every((k) => String(r[k]) === String(given[k])));
    if (!old) { rows.push({ ...defaults, ...given }); return [{ affectedRows: 1 }]; }
    for (const part of (m[3] || '').split(/,(?![^(]*\))/)) {
        const u = /^\s*(\w+)\s*=\s*(?:VALUES\((\w+)\)|(\w+))/i.exec(part);
        if (u && u[1] in OVERRIDE_DEFAULTS) old[u[1]] = u[2] ? given[u[2]] : value(u[3]);
    }
    return [{ affectedRows: 2 }];
}

export function chatBotTables({ channel = {}, custom = [], overrides = [] } = {}) {
    const channels = [{ id: 31, platform: 'twitch', channel_id: '900000001', channel_name: 'maplehollow_tv', is_enabled: 1, command_prefix: '!', cooldown_global: 0, cooldown_user: 0, features_enabled: '{"commands":true}', ...channel }];
    const db = { channels, overrides: overrides.map((o) => ({ ...OVERRIDE_DEFAULTS, channel_id: 31, ...o })), globals: GLOBALS.map((g) => ({ ...g })), asked: [],
        custom: custom.map((c, i) => ({ id: i + 1, channel_id: 31, response: 'hello', cooldown: 5, mod_only: 0, broadcaster_only: 0, is_enabled: 1, use_count: 0, created_by: 'owner', cmd_options: null, ...c })) };
    async function run(sql, p = []) {
        const s = sql.replace(/\s+/g, ' ').trim();
        db.asked.push([s, p]);
        if (/^INSERT INTO tokes_channel_commands/.test(s)) return upsert(db.overrides, s, p, { keys: ['channel_id', 'command_key'], defaults: OVERRIDE_DEFAULTS });
        if (/^UPDATE tokes_custom_commands SET/.test(s)) {
            const row = db.custom.find((c) => c.id === Number(p.at(-1)));
            const cols = [...s.slice(0, s.indexOf(' WHERE ')).matchAll(/(\w+) = \?/g)].map((m) => m[1]);
            if (row) cols.forEach((c, i) => { row[c] = p[i]; });
            return [{ affectedRows: row ? 1 : 0 }];
        }
        if (/^INSERT INTO tokes_custom_commands/.test(s)) { db.custom.push({ id: db.custom.length + 1, is_enabled: 1, use_count: 0, cmd_options: null }); return [Object.assign(upsertInto(db.custom.at(-1), s, p), { insertId: db.custom.length })]; }
        if (/^UPDATE tokes_channels SET features_enabled = JSON_SET\(COALESCE\(features_enabled, '\{\}'\), '\$\.(\w+)'/.test(s)) {
            const key = /'\$\.(\w+)'/.exec(s)[1];
            const row = db.channels.find((c) => c.id === Number(p.at(-1)));
            row.features_enabled = JSON.stringify({ ...JSON.parse(row.features_enabled || '{}'), [key]: p.length > 1 ? JSON.parse(p[0]) : true });
            return [{ affectedRows: 1 }];
        }
        if (/^UPDATE tokes_channels SET (\w+ = \?(, )?)+ WHERE id = \?$/.test(s)) {
            const row = db.channels.find((c) => c.id === Number(p.at(-1)));
            [...s.matchAll(/(\w+) = \?/g)].slice(0, -1).forEach((m, i) => { row[m[1]] = p[i]; });
            return [{ affectedRows: 1 }];
        }
        if (/^INSERT INTO tokes_(profiles|channel_stats|activity_log)/.test(s)) return [{ insertId: 1, affectedRows: 1 }];
        if (/FROM tokes_global_command_config/.test(s)) return [db.globals.filter((g) => !/command_key = \?/.test(s) || g.command_key === p[0]).filter((g) => !/command_key <> \?/.test(s) || g.command_key !== p[1]).map((g) => ({ ...g }))];
        if (/FROM tokes_channel_commands/.test(s)) return [db.overrides.filter((o) => o.channel_id === Number(p[0]) && (!/custom_name = \?/.test(s) || (o.custom_name === p[1] && o.command_key !== p[2])) && (!/ command_key = \?/.test(s) || o.command_key === p[1])).map((o) => ({ ...o }))];
        if (/FROM tokes_custom_commands/.test(s)) return [db.custom.filter((c) => (/WHERE id = \? AND channel_id = \?/.test(s) ? c.id === Number(p[0]) : c.channel_id === Number(p[0]) && (!/command_name = \?/.test(s) || c.command_name === p[1])) && (!/is_enabled = 1/.test(s) || c.is_enabled === 1)).map((c) => ({ ...c }))];
        if (/FROM tokes_channels/.test(s)) {
            const by = /WHERE id = \?/.test(s) ? (c) => c.id === Number(p[0]) : (c) => c.platform === (/platform = '(\w+)'/.exec(s)?.[1] || p[0]) && c.channel_id === String(p.at(-1));
            return [db.channels.filter(by).map((c) => ({ ...c }))];
        }
        return [[]];
    }
    return Object.assign(db, { query: run, execute: run });
}

function upsertInto(row, sql, params) {
    const rows = [];
    upsert(rows, sql, params, { keys: ['channel_id'], defaults: {} });
    Object.assign(row, rows[0], { id: row.id });
    return { affectedRows: 1 };
}
