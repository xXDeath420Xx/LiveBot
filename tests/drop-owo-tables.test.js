/*
 * migrations/by-hand/621_drop_owo_tables.js: the drop of the first OwO game's 44 tables. It is run by hand after a backup, never by a
 * deploy, and refuses when something still writes to one of them or when the backup does not hold what the tables hold. No database here:
 * the statements get their answers from a stand-in, the dump comes from a small script.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { TABLES, NAME, dumpedRows, checkBeforeDrop, dropTables, writeBackup } from '../migrations/by-hand/621_drop_owo_tables.js';
import { selectPending } from '../migrations/run.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owo-drop-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const DAYS = 24 * 60 * 60;
/** A database with some of the tables: { owo_zoo: rows }. */
function fakeDb(rows, { uptime = 10 * DAYS, changed = {}, written = {}, foreign = [] } = {}) {
    const left = { ...rows };
    const log = [];
    const answers = [
        [/SELECT TABLE_NAME AS name FROM information_schema\.TABLES/, () => Object.keys(left).map((name) => ({ name }))],
        [/COUNT\(\*\) AS n FROM `(\w+)`/, (m) => [{ n: String(left[m[1]]) }]],
        [/GLOBAL_STATUS/, () => [{ s: String(uptime) }]],
        [/TABLE_STATISTICS/, () => Object.keys(left).map((name) => ({ name, written: written[name] || null, changed: String(changed[name] || 0) }))],
        [/KEY_COLUMN_USAGE/, () => foreign.map((name) => ({ name }))],
        [/^DROP TABLE `(\w+)`$/, (m) => { assert.ok(m[1] in left, `${m[1]} is there`); delete left[m[1]]; log.push(m[0]); return {}; }],
        [/^(?:DELETE FROM data_retention_policy|INSERT IGNORE INTO migrations)/, (m, params) => { log.push([m[0], params]); return {}; }],
    ];
    return { log, left, query: async (sql, params) => {
        for (const [re, answer] of answers) { const m = re.exec(sql); if (m) return [answer(m, params)]; }
        throw new Error(`no answer for ${sql}`);
    } };
}
let n = 0;
const dumpText = (rows, end = '-- Dump completed on 2026-12-29 12:00:00\n') => '-- MariaDB dump\n\n' + Object.entries(rows).map(([t, k]) =>
    `DROP TABLE IF EXISTS \`${t}\`;\nCREATE TABLE \`${t}\` (\n  \`id\` int\n);\n` + Array.from({ length: k }, (_, i) => `INSERT INTO \`${t}\` VALUES (${i},'INSERT INTO \`owo_gem\` ');\n`).join('')).join('\n') + end;
function backup(rows, end) {
    const file = path.join(dir, `b${++n}.sql.gz`);
    fs.writeFileSync(file, zlib.gzipSync(dumpText(rows, end)));
    return file;
}
const refused = (words) => (err) => err.code === 'DROP_REFUSED' && words.test(err.message);

test('no deploy runs it: the runner only takes the files directly in migrations/', () => {
    const files = fs.readdirSync(path.join(ROOT, 'migrations'));
    const { run, byHand } = selectPending(files, new Set(), 477);
    assert.ok(run.length > 0);
    assert.ok(![...run, ...byHand].some((f) => /owo_tables|by-hand/.test(f)));
    assert.match(read('scripts/ci/migrate-from-scratch.mjs'), /readdirSync\(dir\)\.filter/, 'CI builds its database from the same list of files');
});

test('the list is the 44 tables of that game by name, and nothing is dropped by a pattern', () => {
    const made = [...read('tests/db/baseline-schema.sql').matchAll(/^CREATE TABLE IF NOT EXISTS `(owo_\w+)`/gm)].map((m) => m[1]);
    assert.equal(TABLES.length, 44);
    assert.deepEqual([...TABLES].sort(), made.sort());
    assert.doesNotMatch(read(`migrations/by-hand/${NAME}`), /\bLIKE\b/);
});

test('no code uses these tables any more; only the lists of tables name some, and those skip a table that is gone', () => {
    const named = new RegExp(`\\b(?:${TABLES.join('|')})\\b`);
    const found = [];
    const walk = (at) => {
        for (const e of fs.readdirSync(path.join(ROOT, at), { withFileTypes: true })) {
            if (['node_modules', 'public', 'dist', 'data'].includes(e.name) || e.name.startsWith('.')) continue;
            if (e.isDirectory()) walk(`${at}/${e.name}`);
            else if (/\.(?:js|mjs|cjs|ejs|sh|py)$/.test(e.name) && named.test(read(`${at}/${e.name}`))) found.push(`${at}/${e.name}`);
        }
    };
    for (const at of ['commands', 'core', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'scripts', 'services', 'utils']) walk(at);
    // Lists of tables by name: what is not in a backup, what a deletion covers, what /legal/data explains.
    assert.deepEqual(found.sort(), ['core/backup-tables.js', 'core/privacy-map.js', 'core/privacy-tables.js', 'dashboard/content/legal/data-tables.js']);
});

test('all is well: the check changes nothing, the drop takes exactly the tables that are there', async () => {
    const rows = { owo_zoo: 2, owo_gem: 0, owo_animal: 3 };
    const db = fakeDb(rows);
    const file = backup(rows);
    assert.deepEqual([...await checkBeforeDrop(db, { backup: file })], [['owo_animal', 3], ['owo_gem', 0], ['owo_zoo', 2]]);
    assert.deepEqual(db.log, [], 'nothing changed');
    assert.deepEqual(await dropTables(db, { backup: file }), ['owo_animal', 'owo_gem', 'owo_zoo']);
    assert.deepEqual(db.left, {});
    assert.deepEqual(db.log, ['DROP TABLE `owo_animal`', 'DROP TABLE `owo_gem`', 'DROP TABLE `owo_zoo`',
        ['DELETE FROM data_retention_policy', [TABLES]], ['INSERT IGNORE INTO migrations', [NAME]]]);
    assert.deepEqual(await dropTables(db, { backup: file }), [], 'a second run finds nothing to do');
});

test('it refuses while one of them is written to, and while the database cannot tell yet', async () => {
    const rows = { owo_zoo: 1, owo_gem: 1 };
    const file = backup(rows);
    const stays = async (db, options, words) => {
        await assert.rejects(dropTables(db, { backup: file, ...options }), refused(words));
        assert.deepEqual(db.left, rows, 'every table stays');
        assert.deepEqual(db.log, []);
    };
    await stays(fakeDb(rows, { changed: { owo_gem: 4 } }), {}, /written to since the database started 10 days ago: owo_gem \(4 rows\)/);
    await stays(fakeDb(rows, { written: { owo_zoo: new Date() } }), {}, /owo_zoo \(some rows\)/);
    await stays(fakeDb(rows, { uptime: 3 * 3600 }), {}, /started 3 hours ago/);
    await stays(fakeDb(rows, { uptime: null }), {}, /started 0 hours ago/);
    await stays(fakeDb(rows, { changed: { owo_gem: 4, owo_zoo: 1 } }), { known: ['owo_zoo'] }, /ago: owo_gem \(4 rows\)$/);
    const looked = fakeDb(rows, { changed: { owo_zoo: 1 } });
    assert.equal((await dropTables(looked, { backup: file, known: ['owo_zoo'] })).length, 2, 'a change somebody looked into');
});

test('it refuses without a whole backup that holds what the tables hold', async () => {
    const rows = { owo_zoo: 2, owo_gem: 1 };
    const broken = path.join(dir, 'broken.sql.gz');
    fs.writeFileSync(broken, fs.readFileSync(backup(rows)).subarray(0, 60));
    for (const [file, words] of [
        [undefined, /name the backup/],
        [path.join(dir, 'nowhere.sql.gz'), /not a whole backup: ENOENT/],
        [broken, /not a whole backup/],
        [backup(rows, ''), /last line is not "Dump completed"/],
        [backup({ owo_zoo: 2 }), /owo_gem \(none of 1 rows\)/],
        [backup({ owo_zoo: 1, owo_gem: 1 }), /owo_zoo \(1 of 2 rows\)/],
    ]) {
        const db = fakeDb(rows);
        await assert.rejects(dropTables(db, { backup: file }), refused(words), String(words));
        assert.deepEqual(db.left, rows);
    }
    await assert.rejects(checkBeforeDrop(fakeDb(rows, { foreign: ['critter_pets'] }), { backup: backup(rows) }), refused(/foreign keys into these: critter_pets/));
});

test('the backup: a dump of the tables that are there, whole or not at all, and the password stays off the command line', async () => {
    const rows = { owo_zoo: 2, owo_gem: 0 };
    const seen = path.join(dir, 'seen'), text = path.join(dir, 'dump.sql'), dump = path.join(dir, 'fake-dump');
    fs.writeFileSync(text, dumpText(rows));
    fs.writeFileSync(dump, `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\ncat "\${1#--defaults-extra-file=}" > '${seen}.cnf'\ncat '${text}'\n`, { mode: 0o755 });
    const env = { DB_HOST: '127.0.0.1', DB_USER: 'someone', DB_PASSWORD: 'made "up" \\ word', DB_NAME: 'cf_test' };
    const file = path.join(dir, 'new-folder', 'owo.sql.gz');
    assert.deepEqual([...await writeBackup(fakeDb(rows), file, { env, dump })], [['owo_zoo', 2], ['owo_gem', 0]]);
    assert.deepEqual([...dumpedRows(file)], [['owo_zoo', 2], ['owo_gem', 0]]);
    const args = fs.readFileSync(seen, 'utf8').trim().split('\n');
    assert.match(args[0], /^--defaults-extra-file=/, 'the option file comes first, as mariadb-dump wants it');
    assert.deepEqual(args.slice(-3), ['cf_test', 'owo_gem', 'owo_zoo']);
    assert.ok(args.includes('--skip-extended-insert'), 'one INSERT per row, which is what is counted');
    assert.ok(!args.join(' ').includes('made'), 'no password among the arguments');
    assert.match(fs.readFileSync(`${seen}.cnf`, 'utf8'), /^user="someone"\npassword="made \\"up\\" \\\\ word"$/m);
    assert.equal(fs.existsSync(args[0].split('=')[1]), false, 'the option file is gone');
    await assert.rejects(writeBackup(fakeDb(rows), file, { env, dump }), refused(/there already/));

    fs.writeFileSync(dump, `#!/bin/sh\necho half\nexit 2\n`, { mode: 0o755 });
    const second = path.join(dir, 'new-folder', 'second.sql.gz');
    await assert.rejects(writeBackup(fakeDb(rows), second, { env, dump }), /ended with code 2; no backup was made/);
    await assert.rejects(writeBackup(fakeDb(rows), second, { env, dump: path.join(dir, 'no-such-program') }), /ENOENT/);
    assert.deepEqual(fs.readdirSync(path.dirname(second)), ['owo.sql.gz'], 'nothing half is left behind');
});
