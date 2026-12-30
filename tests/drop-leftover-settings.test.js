/*
 * migrations/by-hand/704_drop_leftover_settings.js: settings and tables nothing uses, taken out of the database by hand after a backup.
 * The database is a stand-in with rows in memory that answers the script's own statements.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { COLUMNS, GONE_COMMANDS, NAME, TABLES, backupText, checkBeforeDrop, dropLeftovers, writeBackup } from '../migrations/by-hand/704_drop_leftover_settings.js';
import { selectPending } from '../migrations/run.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leftovers-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const refused = (words) => (err) => err.code === 'DROP_REFUSED' && words.test(err.message);
const schema = read('tests/db/baseline-schema.sql') + ['078_automod_user_whitelist', '076_twitch_role_sync', '082_throne_full_system', '151_kofi', '367_twitch_analytics_full'].map((f) => read(`migrations/${f}.js`)).join('');
const madeIn = (t) => new RegExp(`CREATE TABLE IF NOT EXISTS \`?${t}\`? \\(\\n([\\s\\S]*?)\\n\\s*\\)`).exec(schema)?.[1] ?? '';
const later = read('migrations/371_twitch_tier_b_round_two.js');   // the e-mail summary's two columns

const quote = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "\\'")}'`);
/** tables: { name: { key, columns: { name: default }, rows: [...] } } */
function fakeDb(tables, { foreign = [] } = {}) {
    const log = [];
    const answers = [
        [/information_schema\.COLUMNS/, (m, [names]) => names.filter((t) => tables[t]).flatMap((t) => Object.keys(tables[t].columns).map((c) => ({ t, c, k: c === tables[t].key ? 'PRI' : '' })))],
        [/KEY_COLUMN_USAGE/, () => foreign.map((name) => ({ name }))],
        [/^SHOW CREATE TABLE `(\w+)`/, (m) => [{ 'Create Table': `CREATE TABLE \`${m[1]}\` (\n${Object.entries(tables[m[1]].columns).map(([c, d]) => `  \`${c}\` text DEFAULT ${quote(d)}`).join(',\n')}\n)` }]],
        [/^SELECT CONCAT\('INSERT INTO `(\w+)`/, (m, p) => tables[m[1]].rows.filter((r) => !p.length || p[0].includes(r.command_name)).map((r) => ({ line: `INSERT INTO \`${m[1]}\` VALUES (${Object.keys(tables[m[1]].columns).map((c) => quote(r[c])).join(', ')});` }))],
        [/^SELECT CONCAT\('UPDATE `(\w+)` SET/, (m, p, sql) => {
            const { rows, columns, key } = tables[m[1]], names = [...sql.matchAll(/`(\w+)` <=> DEFAULT\(`\1`\)/g)].map((x) => x[1]);
            return rows.filter((r) => names.some((c) => (r[c] ?? null) !== columns[c])).map((r) => ({ line: `UPDATE \`${m[1]}\` SET ${names.map((c) => `\`${c}\` = ${quote(r[c])}`).join(', ')} WHERE \`${key}\` = ${quote(r[key])};` }));
        }],
        [/^DROP TABLE `(\w+)`$/, (m) => { assert.ok(tables[m[1]]); delete tables[m[1]]; log.push(m[0]); return {}; }],
        [/^ALTER TABLE `(\w+)` ((?:DROP COLUMN `\w+`(?:, )?)+)$/, (m) => { for (const [, c] of m[2].matchAll(/`(\w+)`/g)) { assert.ok(c in tables[m[1]].columns, c); delete tables[m[1]].columns[c]; } log.push(m[0]); return {}; }],
        [/^DELETE FROM guild_command_restrictions/, (m, [names]) => { const t = tables.guild_command_restrictions, was = t.rows.length; t.rows = t.rows.filter((r) => !names.includes(r.command_name)); return { affectedRows: was - t.rows.length }; }],
        [/^(?:DELETE FROM data_retention_policy|INSERT IGNORE INTO migrations)/, (m, p) => { log.push([m[0], p]); return {}; }],
    ];
    return { log, tables, query: async (sql, params = []) => {
        const text = sql.replace(/\s+/g, ' ').trim();
        for (const [re, answer] of answers) { const m = re.exec(text); if (m) return [answer(m, params, text)]; }
        throw new Error(`no answer for ${text}`);
    } };
}
const G = '100000000000000001', H = '100000000000000002';
const some = () => ({
    level_rewards: { key: 'level', columns: { guild_id: null, level: null, role_id: null }, rows: [{ guild_id: G, level: '5', role_id: '9' }] },
    economy: { key: 'user_id', columns: { user_id: null }, rows: [] },
    ticket_config: { key: 'guild_id', columns: { guild_id: null, support_role_id: null, auto_close_hours: null, use_threads: '0' }, rows: [{ guild_id: G, support_role_id: '7', auto_close_hours: '72', use_threads: '0' }, { guild_id: H, support_role_id: '8', auto_close_hours: null, use_threads: '0' }] },
    guild_command_restrictions: { key: 'command_name', columns: { guild_id: null, command_name: null, allowed: null }, rows: [{ guild_id: G, command_name: 'tarot', allowed: '0' }, { guild_id: G, command_name: 'fun', allowed: '0' }] },
});
const saved = async (db) => { const file = path.join(dir, `${Math.random()}.sql.gz`); await writeBackup(db, file); return file; };

test('no deploy runs it, everything is named one by one, and all of it exists', () => {
    const files = fs.readdirSync(path.join(ROOT, 'migrations'));
    const { run, byHand } = selectPending(files, new Set(), 477);
    assert.ok(![...run, ...byHand].some((f) => f.endsWith(NAME) || /by-hand/.test(f)));
    assert.doesNotMatch(read(`migrations/by-hand/${NAME}`), /\bLIKE\b/);
    for (const t of TABLES) assert.ok(madeIn(t), t);
    for (const [t, names] of Object.entries(COLUMNS)) for (const c of names) assert.match(madeIn(t) + (t === 'twitch_analytics_alerts_config' ? later : ''), new RegExp(`^\\s*(?:\`${c}\`|${c}|\\['${c}',) `, 'm'), `${t}.${c}`);
});

test('no statement in the code uses any of it', () => {
    const sql = [];   // every string that names one of the tables
    const about = new RegExp(`\\b(?:${[...TABLES, ...Object.keys(COLUMNS)].join('|')})\\b`);
    const walk = (at) => {
        for (const e of fs.readdirSync(path.join(ROOT, at), { withFileTypes: true })) {
            if (['node_modules', 'public', 'dist', 'data'].includes(e.name) || e.name.startsWith('.')) continue;
            const f = `${at}/${e.name}`;
            if (e.isDirectory()) walk(f);
            else if (/\.(?:js|mjs|cjs)$/.test(e.name)) for (const [s] of read(f).matchAll(/`[^`]*`|'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g)) if (about.test(s)) sql.push([f, s]);
        }
    };
    for (const at of ['commands', 'core', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'scripts', 'services', 'utils']) walk(at);
    assert.ok(sql.length > 200, `${sql.length} strings`);
    const used = [];
    for (const [f, s] of sql) {
        for (const t of TABLES) if (new RegExp(`\\b(?:FROM|INTO|UPDATE|JOIN|TABLE)\\s+\\\\?\`?${t}\\b`).test(s)) used.push(`${f}: ${t}`);
        for (const [t, names] of Object.entries(COLUMNS)) {
            if (!new RegExp(`\\b(?:FROM|INTO|UPDATE|JOIN)\\s+\\\\?\`?${t}\\b`).test(s)) continue;
            for (const c of names) if (new RegExp(`\\b${c}\\b`).test(s) && !new RegExp(`\\bas\\s+${c}\\b`, 'i').test(s)) used.push(`${f}: ${t}.${c}`);
        }
    }
    assert.deepEqual(used, []);
});

test('the backup puts back what goes: tables whole, columns with the rows that say something, and the rules', async () => {
    const text = await backupText(fakeDb(some()));
    assert.deepEqual(text.trim().split('\n').filter((l) => /^(INSERT|UPDATE|ALTER|--)/.test(l)), [
        `INSERT INTO \`level_rewards\` VALUES ('${G}', '5', '9');`,
        "ALTER TABLE `ticket_config` ADD COLUMN IF NOT EXISTS `auto_close_hours` text DEFAULT NULL;",
        "ALTER TABLE `ticket_config` ADD COLUMN IF NOT EXISTS `use_threads` text DEFAULT '0';",
        `UPDATE \`ticket_config\` SET \`auto_close_hours\` = '72', \`use_threads\` = '0' WHERE \`guild_id\` = '${G}';`,
        `INSERT INTO \`guild_command_restrictions\` VALUES ('${G}', 'tarot', '0');`,
        '-- End of the backup',
    ]);
    assert.match(text, /CREATE TABLE `economy`/, 'also an empty one');
    assert.doesNotMatch(text, /support_role_id/, 'nothing of what stays');
});

test('the drop takes what is on the list and nothing else, and a second run finds nothing', async () => {
    const db = fakeDb(some());
    const backup = await saved(db);
    assert.deepEqual((await checkBeforeDrop(db, { backup })).tables, ['economy', 'level_rewards']);
    assert.deepEqual(db.log, []);
    assert.deepEqual(await dropLeftovers(db, { backup }), ['table economy', 'table level_rewards', 'column ticket_config.auto_close_hours', 'column ticket_config.use_threads', `1 saved rules for ${GONE_COMMANDS.join(', ')}`]);
    assert.deepEqual(Object.keys(db.tables), ['ticket_config', 'guild_command_restrictions']);
    assert.deepEqual(Object.keys(db.tables.ticket_config.columns), ['guild_id', 'support_role_id']);
    assert.deepEqual(db.tables.guild_command_restrictions.rows.map((r) => r.command_name), ['fun']);
    assert.deepEqual(db.log.slice(-2), [['DELETE FROM data_retention_policy', [TABLES]], ['INSERT IGNORE INTO migrations', [NAME]]]);
    assert.deepEqual(await dropLeftovers(db, {}), []);
});

test('it refuses without a backup of exactly what is there now', async () => {
    const stays = async (options, words, change = () => {}, extra) => {
        const db = fakeDb(some(), extra);
        const given = typeof options === 'function' ? await options(db) : options;
        change(db);
        await assert.rejects(dropLeftovers(db, given), refused(words), String(words));
        assert.deepEqual(db.log, []);
        assert.equal(Object.keys(db.tables).length, 4);
    };
    const good = async (db) => ({ backup: await saved(db) });
    await stays({}, /name the backup/);
    await stays({ backup: path.join(dir, 'nowhere') }, /cannot be read/);
    await stays(good, /does not hold what the database holds now/, (db) => { db.tables.ticket_config.rows[1].auto_close_hours = '24'; });
    await stays(good, /does not hold/, (db) => { db.tables.level_rewards.rows.push({ guild_id: H, level: '9', role_id: '1' }); });
    await stays(good, /foreign keys into these: other/, () => {}, { foreign: ['other'] });
    const half = path.join(dir, 'half');
    fs.writeFileSync(half, zlib.gzipSync('CREATE TABLE'));
    await stays({ backup: half }, /is not whole/);
    const db = fakeDb(some()), file = await saved(db);
    await assert.rejects(writeBackup(db, file), refused(/is there already/));
});

test('the commands of the removed rules are gone', async () => {
    const names = new Set();
    const walk = (at) => { for (const e of fs.readdirSync(path.join(ROOT, at), { withFileTypes: true })) { const f = `${at}/${e.name}`; if (e.isDirectory()) walk(f); else if (f.endsWith('.js')) for (const m of read(f).matchAll(/new (?:Slash|ContextMenu)CommandBuilder\(\)\s*\.setName\('([^']+)'\)/g)) names.add(m[1]); } };
    walk('commands');
    assert.ok(names.size > 90, `${names.size} commands`);
    assert.deepEqual(GONE_COMMANDS.filter((c) => names.has(c)), []);
});
