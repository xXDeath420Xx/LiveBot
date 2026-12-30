/*
 * migrations/by-hand/781_drop_sprites.js: the data of the sprite tracker, taken out by hand after a backup that never
 * holds a sign-in. The database is a stand-in with rows in memory that answers the script's own statements.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { NAME, ROWS, SECRET, TABLES, backupText, checkBeforeDrop, dropSprites, writeBackup } from '../migrations/by-hand/781_drop_sprites.js';
import { selectPending } from '../migrations/run.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sprites-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const refused = (words) => (err) => err.code === 'DROP_REFUSED' && words.test(err.message);
const quote = (v) => (v === null || v === undefined ? 'NULL' : `'${v}'`);
const G = '100000000000000001';

function fakeDb(tables, { foreign = [] } = {}) {
    const log = [], sent = [];
    const fits = (t, r) => { const [, k, v] = /(\w+) = '([^']+)'/.exec(ROWS[t] ?? '') ?? []; return !k || r[k] === v; };
    const answers = [
        [/information_schema\.COLUMNS/, (m, [names]) => names.filter((t) => tables[t]).flatMap((t) => tables[t].columns.map((c) => ({ t, c: c.replace('*', ''), k: c === tables[t].columns[0] ? 'PRI' : '', x: c.endsWith('*') ? 'STORED GENERATED' : '' })))],
        [/KEY_COLUMN_USAGE/, () => foreign.map((name) => ({ name }))],
        [/^SELECT COUNT\(\*\) AS n, COALESCE\(SUM\(broken = 2\), 0\) AS seen/, () => { const { rows } = tables.epic_sprite_discord_embeds; return [{ n: rows.length, seen: rows.filter((r) => r.broken === '2').length }]; }],
        [/^SHOW CREATE TABLE `(\w+)`/, (m) => [{ 'Create Table': `CREATE TABLE \`${m[1]}\` ()` }]],
        [/^SELECT CONCAT\('INSERT INTO `(\w+)` \(([^)]*)\) VALUES \(', (.*), '\);'\) AS line/, (m) => tables[m[1]].rows.filter((r) => fits(m[1], r)).map((r) => ({
            line: `INSERT INTO \`${m[1]}\` (${m[2]}) VALUES (${m[3].split(", ', ', ").map((x) => { const c = /^QUOTE\(`(\w+)`\)$/.exec(x); return c ? quote(r[c[1]]) : x === "QUOTE('')" ? "''" : x.slice(1, -1); }).join(', ')});` }))],
        [/^DROP TABLE `(\w+)`$/, (m) => { assert.ok(tables[m[1]]); delete tables[m[1]]; log.push(m[1]); return {}; }],
        [/^DELETE FROM `(\w+)` WHERE/, (m) => { const t = tables[m[1]], was = t.rows.length; t.rows = t.rows.filter((r) => !fits(m[1], r)); return { affectedRows: was - t.rows.length }; }],
        [/^(?:DELETE FROM data_retention_policy|INSERT IGNORE INTO migrations)/, (m, p) => { log.push([m[0], p]); return {}; }],
    ];
    return { log, sent, tables, query: async (sql, params = []) => {
        const text = sql.replace(/\s+/g, ' ').trim(); sent.push(text);
        for (const [re, answer] of answers) { const m = re.exec(text); if (m) return [answer(m, params)]; }
        throw new Error(`no answer for ${text}`);
    } };
}
const some = (broken = '2') => ({
    epic_sprite_accounts: { columns: ['account_id', 'display_name', 'refresh_token_enc', 'device_id_enc', 'device_secret_enc', 'password_hash', 'username_lower*'], rows: [{ account_id: 'a1', display_name: 'Hazel', refresh_token_enc: 'TOP-1', device_id_enc: 'TOP-2', device_secret_enc: 'TOP-3', password_hash: 'TOP-4', username_lower: 'hazel' }] },
    epic_sprite_discord_embeds: { columns: ['id', 'guild_id', 'broken'], rows: [{ id: '1', guild_id: G, broken }] },
    fortnite_feeds: { columns: ['id', 'guild_id', 'enabled'], rows: [{ id: '1', guild_id: G, enabled: '1' }] },
    guild_feature_config: { columns: ['guild_id', 'feature_key'], rows: [{ guild_id: G, feature_key: 'sprites' }, { guild_id: G, feature_key: 'fishing' }] },
});
const saved = async (db) => { const file = path.join(dir, `${Math.random()}.sql.gz`); await writeBackup(db, file); return file; };

test('no deploy runs it, and the eleven tables are named one by one and were made by our migrations', () => {
    const { run, byHand } = selectPending(fs.readdirSync(path.join(ROOT, 'migrations')), new Set(), 477);
    assert.ok(![...run, ...byHand].some((f) => f.endsWith(NAME) || /by-hand/.test(f)));
    assert.equal(TABLES.length, 11);
    assert.ok(![...TABLES, ...Object.keys(ROWS)].some((t) => /fortnite|patch_watchers/.test(t)), 'the news feed and Game news are not on the list');
    assert.doesNotMatch(read(`migrations/by-hand/${NAME}`), /\bLIKE\b/);
    const all = read('tests/db/baseline-schema.sql') + fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => /^\d+_.*\.js$/.test(f)).map((f) => read(`migrations/${f}`)).join('');
    for (const t of TABLES) assert.match(all, new RegExp(`CREATE TABLE IF NOT EXISTS \`?${t}\`?\\s*\\(`), t);
});

test('the backup has everything but the sign-ins and passwords, which are not even asked for', async () => {
    const db = fakeDb(some()), text = await backupText(db);
    assert.deepEqual(text.split('\n').filter((l) => /^(?:INSERT|--)/.test(l)), [
        `-- epic_sprite_accounts: left out on purpose: ${SECRET.epic_sprite_accounts.join(', ')}`,
        "INSERT INTO `epic_sprite_accounts` (`account_id`, `display_name`, `refresh_token_enc`, `device_id_enc`, `device_secret_enc`, `password_hash`) VALUES ('a1', 'Hazel', '', NULL, NULL, NULL);",
        `INSERT INTO \`epic_sprite_discord_embeds\` (\`id\`, \`guild_id\`, \`broken\`) VALUES ('1', '${G}', '2');`,
        `INSERT INTO \`guild_feature_config\` (\`guild_id\`, \`feature_key\`) VALUES ('${G}', 'sprites');`,
        '-- End of the backup',
    ]);
    assert.doesNotMatch(text, /TOP-/);
    for (const c of SECRET.epic_sprite_accounts) assert.ok(!db.sent.some((q) => q.includes(`QUOTE(\`${c}\`)`)), c);
});

test('the drop takes what is on the list and nothing else, and a second run finds nothing', async () => {
    const db = fakeDb(some()), backup = await saved(db);
    assert.deepEqual(await checkBeforeDrop(db, { backup }), ['epic_sprite_accounts', 'epic_sprite_discord_embeds']);
    assert.deepEqual(db.log, []);
    assert.deepEqual(await dropSprites(db, { backup }), ['table epic_sprite_accounts', 'table epic_sprite_discord_embeds', '1 row(s) of guild_feature_config']);
    assert.deepEqual([db.tables.fortnite_feeds.rows.length, db.tables.guild_feature_config.rows.map((r) => r.feature_key)], [1, ['fishing']]);
    assert.deepEqual(await dropSprites(db, {}), []);
});

test('it refuses while no tracker post was closed, and without a backup of exactly what is there now', async () => {
    const stays = async (db, options, words) => { await assert.rejects(dropSprites(db, options), refused(words), String(words)); assert.deepEqual([db.log, Object.keys(db.tables).length], [[], 4]); };
    const early = fakeDb(some('0')); await stays(early, {}, /none of the 1 tracker posts.*release live/);
    const never = path.join(dir, 'never'); await assert.rejects(writeBackup(early, never), refused(/none of the 1 tracker posts/)); assert.ok(!fs.existsSync(never), 'and no backup is begun');
    await stays(fakeDb(some()), {}, /name the backup/);
    await stays(fakeDb(some()), { backup: path.join(dir, 'nowhere') }, /cannot be read/);
    const changed = fakeDb(some()), backup = await saved(changed); changed.tables.epic_sprite_accounts.rows[0].display_name = 'Else';
    await stays(changed, { backup }, /does not hold what the database holds now/);
    const other = fakeDb(some(), { foreign: ['x'] }); await stays(other, { backup: await saved(other) }, /foreign keys into these: x/);
    const half = path.join(dir, 'half'); fs.writeFileSync(half, zlib.gzipSync('CREATE')); await stays(fakeDb(some()), { backup: half }, /is not whole/);
});

test('a row the database cannot write as one line stops the backup, it is not left out', async () => {
    const db = fakeDb(some()), { query } = db;
    db.query = async (sql, params) => { const [rows] = await query(sql, params); return [/^SELECT CONCAT\('INSERT INTO `epic_sprite_accounts`/.test(sql) ? rows.map(() => ({ line: null })) : rows]; };
    const file = path.join(dir, 'long');
    await assert.rejects(writeBackup(db, file), refused(/a row of epic_sprite_accounts is too long/));
    assert.ok(!fs.existsSync(file));
});
