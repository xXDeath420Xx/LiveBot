// The generated settings pages against the real tables: every page can be saved as a browser sends it, also with every box emptied, and every
// field fits its column. Found 2026-12-29: "VC sounds" could never be saved (text in a JSON column), "Stream sign-up" answered "Failed to save"
// until a channel was chosen, and emptying a number box failed on nine pages.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { saveFeatureConfig } from '../dashboard/routes/api/features/feature-config.js';

const GUILD = '900000000000000731';
const pages = Object.entries(FEATURE_SPECS).filter(([, s]) => s.fields?.length);
const tables = pages.filter(([, s]) => s.storage?.kind === 'table');
const LISTS = ['channels', 'roles', 'days', 'checks'];
const JSON_TYPES = [...LISTS, 'numbers', 'steps'];
const clean = async () => {
    for (const [, s] of tables) await pool.query('DELETE FROM ?? WHERE ?? = ?', [s.storage.table, s.storage.key, GUILD]);
    await pool.query('DELETE FROM guild_feature_config WHERE guild_id = ?', [GUILD]);
};
after(async () => { await clean(); await pool.end().catch(() => {}); });

/** What the browser sends for a page nobody touched, or (`empty`) with every box cleared. */
const body = (spec, empty) => Object.fromEntries(spec.fields.map((f) => {
    if (f.type === 'toggle') return [f.key, !empty && !!Number(f.default ?? 0)];
    if (LISTS.includes(f.type)) return [f.key, []];
    // AutoMod heat's own editors send the object and the list themselves.
    if (f.type === 'numbers') return [f.key, empty ? {} : JSON.parse(f.default)];
    if (f.type === 'steps') return [f.key, empty ? [] : JSON.parse(f.default)];
    const first = f.type === 'select' ? f.options?.[0]?.value ?? '' : '';
    const shown = f.scale && f.default !== undefined ? Math.round(f.default * f.scale) : f.default;   // a stored 0.05 is 5 % on the page
    return [f.key, empty ? first : String(shown ?? first)];
}));

test('every page can be saved, untouched and with every box emptied', async () => {
    await clean();
    const failed = [];
    for (const [key, spec] of pages) {
        for (const empty of [false, true]) {
            const r = await saveFeatureConfig(GUILD, key, body(spec, empty), { user: { id: '1' }, page: key }).catch((e) => ({ status: 500, json: { error: e.message } }));
            const asksFirst = r.status === 400 && spec.fields.some((f) => f.required) && / first\.$/.test(r.json.error);
            if (r.status !== 200 && !asksFirst) failed.push(`${key}${empty ? ' (emptied)' : ''}: ${r.status} ${r.json.error}`);
        }
    }
    assert.deepEqual(failed, []);
});

test('times are stored as a list, and something that is not a time is refused', async () => {
    const save = (schedule_times) => saveFeatureConfig(GUILD, 'vc-sounds', { mode: 'scheduled', schedule_times }, { user: { id: '1' } });
    assert.equal((await save('20:30, 9:05')).status, 200);
    const [[row]] = await pool.query('SELECT schedule_times FROM vc_sound_config WHERE guild_id = ?', [GUILD]);
    assert.deepEqual(typeof row.schedule_times === 'string' ? JSON.parse(row.schedule_times) : row.schedule_times, ['09:05', '20:30']);
    assert.equal((await save('25:00')).status, 400);
    assert.match((await save('')).json.error, /Fill in "Times" first/);
});

test('every field fits its column', async () => {
    const [cols] = await pool.query('SELECT TABLE_NAME t, COLUMN_NAME c, DATA_TYPE dt, COLUMN_TYPE ct, CHARACTER_MAXIMUM_LENGTH len, IS_NULLABLE nul, COLUMN_DEFAULT def FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()');
    const [checks] = await pool.query("SELECT TABLE_NAME t, CONSTRAINT_NAME c FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND CHECK_CLAUSE LIKE 'json_valid%'");
    const by = new Map(cols.map((c) => [`${c.t}.${c.c}`, c]));
    const json = new Set(checks.map((c) => `${c.t}.${c.c}`));
    const wrong = [];
    for (const [key, spec] of tables) for (const f of spec.fields) {
        const at = `${spec.storage.table}.${f.key}`, c = by.get(at), say = (why) => wrong.push(`${key}.${f.key} (${f.type}): ${why}`);
        if (!c) { say(`no column ${at}`); continue; }
        if (json.has(at) && !JSON_TYPES.includes(f.type) && !f.list) say('the column takes JSON only, the page sends text');
        if (f.type === 'select' && c.dt === 'enum') for (const o of f.options || []) if (o.value !== '' && !c.ct.includes(`'${o.value}'`)) say(`"${o.value}" is not one of ${c.ct}`);
        const max = f.maxLength || { message: 2000, multiline: 4000 }[f.type] || 500;
        if (['text', 'multiline', 'message'].includes(f.type) && !f.list && c.dt === 'varchar' && c.len < max) say(`the page allows ${max} characters, the column holds ${c.len}`);
        const noDefault = c.nul === 'NO' && (c.def === null || c.def === 'NULL');
        if (noDefault && !f.required && f.default === undefined && f.type !== 'toggle' && !LISTS.includes(f.type)) say('the column refuses an empty value: make the field required or give it a default');
    }
    assert.deepEqual(wrong, []);
});
