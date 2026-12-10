/**
 * Migration 531 — cannabis & grow off by default, dashboard opt-in: keep them on where they are used today (2026-12-09).
 *
 * The new code turns Cannabis, Grow, the 4/20 holiday and the Twitch/Kick smoke games off until they are switched on.
 * This one-time migration switches them on explicitly where they are in use, and never changes a choice already stored:
 *
 *   cannabis / grow   guild_feature_config `enabled` = 1 (updated_by 'migration-531') in servers with activity in the
 *                     CANNABIS_ACTIVITY_TABLES / GROW_ACTIVITY_TABLES, command_usage (command in CANNABIS_COMMANDS / 'grow')
 *                     or command_usage_daily (the path's first word in CANNABIS_COMMANDS / 'grow'), and for cannabis also
 *                     servers that set a cannabis command up: a guild_command_restrictions row with allowed = 1 for one of
 *                     CANNABIS_COMMANDS (owner ruling 2026-12-10: a server that set it up is a current user). Only where
 *                     the stored config has no `enabled` key or a null one. Other stored settings are kept (JSON_SET).
 *                     'join' is not a cannabis activity: 1218757190559596585's custom !join was shadowed by the smoke circle.
 *   guild_scoped_commands  main-bot servers (no guild_bot_mapping row) where cannabis or grow ends up on and that have no
 *                     row get one with command_names '[]' (the switch alone decides cannabis/grow; '[]' adds nothing else).
 *                     The old code reads '[]' as "nothing", so this is safe before the new code lands. A row the bot owner
 *                     turned off (enabled = 0) is left as it is.
 *   4/20              servers where cannabis ends up on and that have no 'fourtwenty' holiday_countdowns row get one with
 *                     enabled = 1 (other columns default: no announcement, announce_channel_id is NULL).
 *   smoke games       Twitch/Kick channels (tokes_channels) that used chat commands (a 'command' row in tokes_activity_log)
 *                     with their chat commands switched on (features_enabled.commands === true; without it no smoke game
 *                     ever answered) get each of SMOKE_GAME_KEYS that is absent or null set to true. A stored true/false is
 *                     kept; any other stored value is left and reported. New channels the stream bot adds
 *                     ({"emote_filter": false}) have chat commands off, so they are never touched.
 *
 * Grow tips (tips_channel_id) are not set here: the old code picked a channel by name (grow-tips, daily-tips,
 * grow-help) from Discord's cache, and the database has no channel-name list to repeat that with. No tip was posted
 * 2026-11-30 .. 2026-12-09, so nothing is lost.
 *
 * Every write re-checks its condition in SQL (only an unset key, INSERT IGNORE), so a value saved between the read and
 * the write is never overwritten. Re-running plans and writes nothing. Tables that do not exist are skipped (staging).
 * One console.log per category with the count and the ids. up(db, { dryRun: true }) logs the plan and writes nothing.
 * Tested in tests/migration-531-smoke-grandfather.test.js (plan) and tests/migration-531-smoke-grandfather-db.test.js.
 */
export const CANNABIS_ACTIVITY_TABLES = Object.freeze(['daily_joints', 'joint_claims', 'tokes', 'smoke_circles', 'toke_sessions', 'toke_user_stats', 'toke_user_achievements', 'fourtwenty_panels']);
export const GROW_ACTIVITY_TABLES = Object.freeze(['grow_journals', 'grow_reminders', 'grow_timers', 'grow_competitions', 'grow_harvest_stats']);
/** The cannabis command names of core/feature-config-spec.js COMMAND_FEATURE_MAP (2026-12-09), without 'join'. */
export const CANNABIS_COMMANDS = Object.freeze(['cannabis', 'smokecircle', 'puff', 'pass', 'endcircle', 'cheers', 'dailyjoint']);
export const SMOKE_GAME_KEYS = Object.freeze(['tokes', 'spark', 'sessions', 'strains', 'trivia']);
export const UPDATED_BY = 'migration-531';
export const SCOPED_NOTE = 'Added by migration 531: cannabis/grow switched on';

const ON_VALUES = new Set([true, 1, '1', 'true']); // core/feature-config.js isEnabledValue

function parseJson(v) {
    if (v == null) return { ok: true, value: null };
    if (typeof v !== 'string') return { ok: true, value: v };
    try { return { ok: true, value: JSON.parse(v) }; } catch { return { ok: false, value: null }; }
}
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const uniq = (ids) => [...new Set((ids || []).map(String).filter(Boolean))];

/**
 * The grandfathering plan. Pure: every input is an array of plain rows as the SELECTs in collect() return them.
 * @returns {{ cannabisOn: string[], growOn: string[], scopedInserts: string[], holidayInserts: string[],
 *   chatSwitches: {id: number, keys: string[]}[],
 *   skipped: {what: string, id: string|number, reason: string}[] }}
 */
export function planGrandfather({
    cannabisActive = [], growActive = [], featureRows = [], scopedRows = [], customGuilds = [], holidayRows = [],
    chatChannels = [], activeChatChannelIds = [],
} = {}) {
    const skipped = [];
    const stored = new Map(); // `${feature}:${guild}` -> { explicit: boolean, on: boolean } | 'unreadable'
    for (const r of featureRows) {
        const { ok, value } = parseJson(r.config);
        const key = `${r.feature_key}:${r.guild_id}`;
        if (!ok || !isPlainObject(value)) { stored.set(key, 'unreadable'); continue; }
        const enabled = value.enabled;
        stored.set(key, { explicit: enabled !== undefined && enabled !== null, on: ON_VALUES.has(enabled) });
    }

    const switchOn = (feature, active) => {
        const on = [];
        for (const gid of uniq(active)) {
            const s = stored.get(`${feature}:${gid}`);
            if (s === 'unreadable') skipped.push({ what: feature, id: gid, reason: 'stored settings could not be read' });
            else if (s?.explicit) { if (!s.on) skipped.push({ what: feature, id: gid, reason: 'switched off by the server' }); }
            else on.push(gid);
        }
        return on.sort();
    };
    const cannabisOn = switchOn('cannabis', cannabisActive);
    const growOn = switchOn('grow', growActive);

    // On after this migration: switched on now, or already switched on.
    const endsOn = (feature, newly) => {
        const out = new Set(newly);
        for (const [key, s] of stored) {
            if (s !== 'unreadable' && s.on && key.startsWith(`${feature}:`)) out.add(key.slice(feature.length + 1));
        }
        return out;
    };
    const cannabisEnds = endsOn('cannabis', cannabisOn);
    const growEnds = endsOn('grow', growOn);

    const custom = new Set(uniq(customGuilds));
    const scoped = new Map(scopedRows.map((r) => [String(r.guild_id), Number(r.enabled) === 1]));
    const scopedInserts = [];
    for (const gid of [...new Set([...cannabisEnds, ...growEnds])].sort()) {
        if (custom.has(gid)) continue;
        if (!scoped.has(gid)) scopedInserts.push(gid);
        else if (!scoped.get(gid)) skipped.push({ what: 'scoped', id: gid, reason: 'per-server commands turned off by the bot owner' });
    }

    const holidayByGuild = new Map(holidayRows.filter((r) => r.slug === 'fourtwenty').map((r) => [String(r.guild_id), r]));
    const holidayInserts = [];
    for (const gid of [...cannabisEnds].sort()) {
        const row = holidayByGuild.get(gid);
        if (!row) holidayInserts.push(gid);
        else if (row.enabled !== undefined && Number(row.enabled) === 0) skipped.push({ what: 'holiday', id: gid, reason: '4/20 switched off by the server' });
    }

    const active = new Set(activeChatChannelIds.map(Number));
    const chatSwitches = [];
    for (const ch of chatChannels) {
        const id = Number(ch.id);
        if (!active.has(id)) continue;
        const { ok, value } = parseJson(ch.features_enabled);
        if (!ok || (ch.features_enabled != null && !isPlainObject(value))) {
            skipped.push({ what: 'chat', id, reason: 'features_enabled could not be read' });
            continue;
        }
        if (value?.commands !== true) continue; // chat commands off: no smoke game ever answered here
        const keys = [];
        const odd = [];
        for (const k of SMOKE_GAME_KEYS) {
            const v = value[k];
            if (v === undefined || v === null) keys.push(k);
            else if (v !== true && v !== false) odd.push(`${k}=${JSON.stringify(v)}`);
        }
        if (odd.length) skipped.push({ what: 'chat', id, reason: `left as stored: ${odd.join(', ')}` });
        if (keys.length) chatSwitches.push({ id, keys });
    }
    chatSwitches.sort((a, b) => a.id - b.id);

    return { cannabisOn, growOn, scopedInserts, holidayInserts, chatSwitches, skipped };
}

async function hasTable(db, table) {
    const [t] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return t.length > 0;
}

async function hasColumn(db, table, column) {
    const [t] = await db.query(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, column]);
    return t.length > 0;
}

async function guildsIn(db, tables, commands, { restrictions = false } = {}) {
    const ids = new Set();
    const list = commands.map(() => '?').join(', ');
    for (const t of tables) {
        if (!(await hasTable(db, t)) || !(await hasColumn(db, t, 'guild_id'))) continue;
        const [rows] = await db.query(`SELECT DISTINCT guild_id FROM \`${t}\` WHERE guild_id IS NOT NULL AND guild_id <> ''`);
        for (const r of rows) ids.add(String(r.guild_id));
    }
    if (commands.length && (await hasTable(db, 'command_usage'))) {
        const [rows] = await db.query(
            `SELECT DISTINCT guild_id FROM command_usage WHERE command IN (${list}) AND guild_id <> ''`,
            commands);
        for (const r of rows) ids.add(String(r.guild_id));
    }
    if (commands.length && (await hasTable(db, 'command_usage_daily'))) {
        // path is the command and its subcommands ("cannabis toke"): the first word is the command.
        const [rows] = await db.query(
            `SELECT DISTINCT guild_id FROM command_usage_daily WHERE SUBSTRING_INDEX(path, ' ', 1) IN (${list}) AND guild_id <> ''`,
            commands);
        for (const r of rows) ids.add(String(r.guild_id));
    }
    if (restrictions && commands.length && (await hasTable(db, 'guild_command_restrictions'))) {
        // The server set the command up (allowed); a denied row (allowed = 0) is not a sign of use.
        const [rows] = await db.query(
            `SELECT DISTINCT guild_id FROM guild_command_restrictions WHERE command_name IN (${list}) AND allowed = 1 AND guild_id <> ''`,
            commands);
        for (const r of rows) ids.add(String(r.guild_id));
    }
    return [...ids];
}

async function rowsOf(db, table, sql, params = []) {
    if (!(await hasTable(db, table))) return [];
    const [rows] = await db.query(sql, params);
    return rows;
}

/** Read everything planGrandfather needs. Read-only. */
export async function collect(db) {
    const tc = await hasTable(db, 'tokes_channels');
    return {
        cannabisActive: await guildsIn(db, CANNABIS_ACTIVITY_TABLES, CANNABIS_COMMANDS, { restrictions: true }),
        growActive: await guildsIn(db, GROW_ACTIVITY_TABLES, ['grow']),
        featureRows: await rowsOf(db, 'guild_feature_config',
            "SELECT guild_id, feature_key, config FROM guild_feature_config WHERE feature_key IN ('cannabis', 'grow')"),
        scopedRows: await rowsOf(db, 'guild_scoped_commands', 'SELECT guild_id, enabled FROM guild_scoped_commands'),
        customGuilds: (await rowsOf(db, 'guild_bot_mapping', 'SELECT guild_id FROM guild_bot_mapping')).map((r) => String(r.guild_id)),
        holidayRows: await rowsOf(db, 'holiday_countdowns',
            "SELECT guild_id, slug, enabled FROM holiday_countdowns WHERE slug = 'fourtwenty'"),
        chatChannels: tc ? (await db.query('SELECT id, features_enabled FROM tokes_channels'))[0] : [],
        activeChatChannelIds: tc && (await hasTable(db, 'tokes_activity_log'))
            ? (await db.query(`SELECT DISTINCT a.channel_id FROM tokes_activity_log a JOIN tokes_channels c ON c.id = a.channel_id
                               WHERE a.event_type = 'command'`))[0].map((r) => Number(r.channel_id))
            : [],
    };
}

// True when the JSON value at `path` is missing or JSON null (JSON_TYPE gives 'NULL' for null, SQL NULL when missing).
const unset = (col, path) => `COALESCE(JSON_TYPE(JSON_EXTRACT(${col}, '${path}')), 'NULL') = 'NULL'`;

/**
 * Write a plan. Every statement re-checks its condition, so nothing stored meanwhile is overwritten. A table that does
 * not exist is not written (the same information_schema check collect() makes). Returns counts.
 */
export async function applyPlan(db, plan) {
    const n = { cannabis: 0, grow: 0, scoped: 0, holiday: 0, chatKeys: 0 };
    const exists = new Map();
    const has = async (t) => { if (!exists.has(t)) exists.set(t, await hasTable(db, t)); return exists.get(t); };
    for (const [feature, ids] of [['cannabis', (await has('guild_feature_config')) ? plan.cannabisOn : []],
        ['grow', (await has('guild_feature_config')) ? plan.growOn : []]]) {
        for (const gid of ids) {
            const [u] = await db.query(
                `UPDATE guild_feature_config SET config = JSON_SET(config, '$.enabled', 1), updated_by = ?
                 WHERE guild_id = ? AND feature_key = ? AND JSON_TYPE(config) = 'OBJECT' AND ${unset('config', '$.enabled')}`,
                [UPDATED_BY, gid, feature]);
            if (u.affectedRows) { n[feature] += 1; continue; }
            const [i] = await db.query(
                'INSERT IGNORE INTO guild_feature_config (guild_id, feature_key, config, updated_by) VALUES (?, ?, ?, ?)',
                [gid, feature, '{"enabled":1}', UPDATED_BY]);
            n[feature] += i.affectedRows ? 1 : 0;
        }
    }
    for (const gid of (await has('guild_scoped_commands')) ? plan.scopedInserts : []) {
        const [r] = await db.query(
            'INSERT IGNORE INTO guild_scoped_commands (guild_id, enabled, command_names, note) VALUES (?, 1, ?, ?)',
            [gid, '[]', SCOPED_NOTE]);
        n.scoped += r.affectedRows ? 1 : 0;
    }
    for (const gid of (await has('holiday_countdowns')) ? plan.holidayInserts : []) {
        const [r] = await db.query("INSERT IGNORE INTO holiday_countdowns (guild_id, slug, enabled) VALUES (?, 'fourtwenty', 1)", [gid]);
        n.holiday += r.affectedRows ? 1 : 0;
    }
    for (const s of (await has('tokes_channels')) ? plan.chatSwitches : []) {
        for (const k of s.keys) {
            if (!SMOKE_GAME_KEYS.includes(k)) continue; // the key goes into the SQL text: only the known ones
            const [r] = await db.query(
                `UPDATE tokes_channels SET features_enabled = JSON_SET(COALESCE(features_enabled, '{}'), '$.${k}', JSON_EXTRACT('true', '$'))
                 WHERE id = ? AND (features_enabled IS NULL OR (JSON_TYPE(features_enabled) = 'OBJECT' AND ${unset('features_enabled', `$.${k}`)}))`,
                [s.id]);
            n.chatKeys += r.affectedRows ? 1 : 0;
        }
    }
    return n;
}

function logPlan(plan, dryRun) {
    const tag = dryRun ? 'migration 531 (dry run)' : 'migration 531';
    const line = (label, ids) => console.log(`${tag}: ${label}: ${ids.length}${ids.length ? ` — ${ids.join(', ')}` : ''}`);
    line('cannabis switched on', plan.cannabisOn);
    line('grow switched on', plan.growOn);
    line('guild_scoped_commands rows added (main bot)', plan.scopedInserts);
    line('4/20 holiday rows added', plan.holidayInserts);
    line('chat channels given smoke games', plan.chatSwitches.map((s) => `${s.id} (${s.keys.join(', ')})`));
    line('left as stored', plan.skipped.map((s) => `${s.what} ${s.id}: ${s.reason}`));
}

export async function up(db, { dryRun = false } = {}) {
    const plan = planGrandfather(await collect(db));
    logPlan(plan, dryRun);
    if (dryRun) return plan;
    const n = await applyPlan(db, plan);
    console.log(`migration 531: written — cannabis ${n.cannabis}, grow ${n.grow}, scoped rows ${n.scoped}, 4/20 rows ${n.holiday}, chat game switches ${n.chatKeys}`);
    return plan;
}

/**
 * No-op. After this runs, a switch set here cannot be told apart from one the server saved itself (only updated_by,
 * which the next dashboard save replaces), so undoing it could switch off what a server has since chosen. To undo by
 * hand: guild_feature_config rows with updated_by = 'migration-531', guild_scoped_commands rows with note SCOPED_NOTE.
 */
export async function down() {}

export default { up, down, planGrandfather, collect, applyPlan };
