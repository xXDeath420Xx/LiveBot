/*
 * What older versions of the music player left behind (migrations/by-hand/694_drop_old_music.js): two tables that counted who
 * heard which song and were never read, and four settings nothing asks. No code writes or reads them any more; they are dropped by
 * hand after a backup, by name. The checks they share with the other drops are tested in tests/drop-owo-tables.test.js. No database.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { COLUMNS, NAME, TABLES, checkBeforeDrop, dropTables } from '../migrations/by-hand/694_drop_old_music.js';
import { selectPending } from '../migrations/run.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'music-drop-'));
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); setTimeout(() => process.exit(process.exitCode ?? 0), 300).unref(); });

/** A database with these tables ({ name: rows }) and these columns of music_config. */
function fakeDb(rows, columns, { changed = {} } = {}) {
    const left = { ...rows }, cols = [...columns], log = [];
    const answers = [
        [/SELECT TABLE_NAME AS name FROM information_schema\.TABLES/, (m, [names]) => names.filter((n) => n in left).map((name) => ({ name }))],
        [/FROM information_schema\.COLUMNS/, (m, [table, list]) => (table === 'music_config' ? cols.filter((c) => list.includes(c)).map((name) => ({ name })) : [])],
        [/COUNT\(\*\) AS n FROM `(\w+)`/, (m) => [{ n: left[m[1]] }]],
        [/GLOBAL_STATUS/, () => [{ s: '864000' }]],
        [/TABLE_STATISTICS/, (m, [names]) => names.map((name) => ({ name, written: null, changed: changed[name] || 0 }))],
        [/KEY_COLUMN_USAGE/, () => []],
        [/^DROP TABLE `(\w+)`$/, (m) => { delete left[m[1]]; log.push(m[0]); }],
        [/^ALTER TABLE `music_config` .+$/, (m) => { for (const [, c] of m[0].matchAll(/DROP COLUMN `(\w+)`/g)) cols.splice(cols.indexOf(c), 1); log.push(m[0]); }],
        [/^(?:DELETE FROM data_retention_policy|INSERT IGNORE INTO migrations)/, (m, params) => { log.push([m[0], params]); }],
    ];
    return { log, left, cols, query: async (sql, params) => {
        for (const [re, answer] of answers) { const m = re.exec(sql); if (m) return [answer(m, params)]; }
        throw new Error(`no answer for ${sql}`);
    } };
}
function backup(rows) {
    const file = path.join(dir, `${Math.random()}.sql.gz`);
    fs.writeFileSync(file, zlib.gzipSync(Object.entries(rows).map(([t, n]) => `CREATE TABLE \`${t}\` (\n);\n${`INSERT INTO \`${t}\` VALUES (1);\n`.repeat(n)}`).join('') + '\n-- Dump completed on 2026-12-29\n'));
    return file;
}
const ROWS = { music_user_metrics: 3, music_song_metrics: 2, music_config: 4, music_play_log: 5 };
const old = [...COLUMNS.music_config, 'enabled', 'start_volume'];

test('two tables and four columns, by name, and no deploy runs it', () => {
    assert.deepEqual([[...TABLES], COLUMNS], [['music_user_metrics', 'music_song_metrics'], { music_config: ['is_enabled', 'voice_channel_ids', 'default_volume', 'dj_enabled'] }]);
    const { run, byHand } = selectPending(fs.readdirSync(path.join(ROOT, 'migrations')), new Set(), 0);
    assert.ok(![...run, ...byHand].some((f) => /drop_old_music|by-hand/.test(f)));
    assert.doesNotMatch(read(`migrations/by-hand/${NAME}`), /\bLIKE\b/);
});

test('the backup has to hold the settings too; then the tables go, and only those columns', async () => {
    const db = fakeDb(ROWS, old);
    await assert.rejects(dropTables(db, { backup: backup({ music_user_metrics: 3, music_song_metrics: 2 }) }), /does not hold what the tables hold now: music_config \(none of 4 rows\)/);
    const file = backup(ROWS);
    assert.deepEqual([...await checkBeforeDrop(db, { backup: file })], [['music_user_metrics', 3], ['music_song_metrics', 2], ['music_config', 4]]);
    assert.deepEqual(db.log, [], 'nothing changed so far');
    assert.deepEqual(await dropTables(db, { backup: file }), ['music_user_metrics', 'music_song_metrics', 'music_config.is_enabled', 'music_config.voice_channel_ids', 'music_config.default_volume', 'music_config.dj_enabled']);
    assert.deepEqual([db.left, db.cols], [{ music_config: 4, music_play_log: 5 }, ['enabled', 'start_volume']]);
    assert.deepEqual(db.log, ['DROP TABLE `music_user_metrics`', 'DROP TABLE `music_song_metrics`',
        'ALTER TABLE `music_config` DROP COLUMN `is_enabled`, DROP COLUMN `voice_channel_ids`, DROP COLUMN `default_volume`, DROP COLUMN `dj_enabled`',
        ['DELETE FROM data_retention_policy', [TABLES]], ['INSERT IGNORE INTO migrations', [NAME]]], 'the table that points at the other one first');
    assert.equal((await checkBeforeDrop(db, {})).size, 0, 'a second run finds nothing to do');
});

test('it refuses while songs are still counted, and goes on where it stopped', async () => {
    const counted = fakeDb(ROWS, old, { changed: { music_song_metrics: 7 } });
    await assert.rejects(dropTables(counted, { backup: backup(ROWS) }), /written to since the database started 10 days ago: music_song_metrics \(7 rows\)/);
    assert.deepEqual(counted.log, []);
    const half = fakeDb({ music_config: 4 }, ['dj_enabled', 'enabled']);
    assert.deepEqual(await dropTables(half, { backup: backup({ music_config: 4 }) }), ['music_config.dj_enabled']);
});

test('no code names them any more; only the lists for privacy, backups and /legal/data do, until they are gone', () => {
    const tables = new RegExp(`\\b(?:${TABLES.join('|')})\\b|music-metrics|startDJDirectly`);
    // The columns have names other tables use too: a statement about music_config, up to its end, or the settings a page gets.
    const columns = new RegExp(`\\bmusic_config\\b(?:(?!',\\s*\\n)[^;\`]){0,600}\\b(?:${COLUMNS.music_config.join('|')})\\b|\\b(?:muCfg|musicConfig)\\??\\.(?:${COLUMNS.music_config.join('|')})\\b`);
    const found = [];
    const walk = (at) => {
        for (const e of fs.readdirSync(path.join(ROOT, at), { withFileTypes: true })) {
            if (['node_modules', 'public', 'dist', 'data'].includes(e.name) || e.name.startsWith('.')) continue;
            if (e.isDirectory()) walk(`${at}/${e.name}`);
            else if (/\.(?:js|mjs|cjs|ejs|sh|py)$/.test(e.name)) { const text = read(`${at}/${e.name}`).replace(/^\s*(?:\*|\/\/).*$/gm, ''); if (tables.test(text) || columns.test(text)) found.push(`${at}/${e.name}`); }
        }
    };
    for (const at of ['commands', 'core', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'scripts', 'services', 'utils']) walk(at);
    assert.deepEqual(found.sort(), ['core/backup-tables.js', 'core/privacy-tables.js', 'dashboard/content/legal/data-tables.js']);
});

test('a song that ends: the DJ still deletes the file of what it said, and nothing else is written', async () => {
    const DJManager = createRequire(import.meta.url)('../core/dj-manager.cjs').default;
    const dj = new DJManager({ player: { events: new EventEmitter() }, user: { id: '9' } });
    const queue = { guild: { id: '200000000000000001' }, tracks: { size: 0 }, metadata: {} }, said = path.join(dir, 'said.wav');
    fs.writeFileSync(said, 'x');
    await dj.onPlayerFinish(queue, { title: 'A song', url: said, requestedBy: { id: '100000000000000001' } });
    assert.ok(fs.existsSync(said), 'an ordinary track is left alone');
    await dj.onPlayerFinish(queue, { title: 'What it said', url: said, metadata: { isDJCommentary: true } });
    for (let i = 0; i < 100 && fs.existsSync(said); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(!fs.existsSync(said));
});
