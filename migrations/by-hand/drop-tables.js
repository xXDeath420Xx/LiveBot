/**
 * BY HAND: the checks, the backup and the drop behind the scripts in this folder. Each of them names tables, or columns of a
 * table that stays, that nothing uses any more. No deploy runs them: migrations/run.js, scripts/deploy.sh and CI only take the
 * files directly in migrations/.
 *
 *   node migrations/by-hand/<script> --write-backup=<new file>.sql.gz     makes the backup, then checks everything
 *   node migrations/by-hand/<script> --backup=<file>                      only checks everything
 *   node migrations/by-hand/<script> --backup=<file> --drop               checks everything, then drops
 *
 * It refuses unless
 *   1. the database has been up for a day and no row of the tables that go changed in that time. The database counts the
 *      changes (information_schema.TABLE_STATISTICS) and knows the last write since its start (UPDATE_TIME). Two things
 *      may still delete rows there: a member's /privacy delete, and the clean-up after a server that removed the bot
 *      (core/departed-guild-data-purge.js). When that was it, name the table: --known-change=<table>,<table>
 *   2. no other table has a foreign key into one of them;
 *   3. the backup is whole (a sound gzip file that ends with "Dump completed") and holds as many rows of each table as
 *      the table has now, also of a table that only loses columns.
 * Running it twice does no harm: what is gone is skipped.
 *
 * Put it back:  zcat <the backup> | mariadb <database>   (a table that only lost columns: load it into another database first)
 *
 *   dropper({ name, tables, columns }) -> { checkBeforeDrop, dropTables, writeBackup }    columns: { table: [column, ...] }
 *   runByHand(import.meta.url, dropper)     the command line above
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const DAY = 24 * 60 * 60;
const refuse = (why) => Object.assign(new Error(`Refused: ${why}`), { code: 'DROP_REFUSED' });
const total = (rows) => [...rows.values()].reduce((a, b) => a + b, 0);

/** The tables in a backup made by writeBackup (one INSERT per row): Map(name -> rows). Throws when the file is not whole. */
export function dumpedRows(file) {
    const text = zlib.gunzipSync(fs.readFileSync(file), { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
    if (!/\n-- Dump completed[^\n]*\s*$/.test(text)) throw new Error('its last line is not "Dump completed"');
    const rows = new Map();
    for (const [, name] of text.matchAll(/^CREATE TABLE `(\w+)`/gm)) rows.set(name, 0);
    for (const [, name] of text.matchAll(/^INSERT INTO `(\w+)` /gm)) rows.set(name, (rows.get(name) || 0) + 1);
    return rows;
}

export function dropper({ name: script, tables, columns = {} }) {
    /** What is still there, of the tables that go and of those that lose columns: Map(name -> rows). */
    async function tablesNow(db) {
        const [there] = await db.query('SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)', [tables]);
        const now = new Map();
        const names = [...tables.filter((t) => there.some((r) => r.name === t)), ...(await columnsNow(db)).keys()];
        for (const name of names) {
            const [[{ n }]] = await db.query(`SELECT COUNT(*) AS n FROM \`${name}\``);
            now.set(name, Number(n));
        }
        return now;
    }

    /** The columns that are still there: Map(table -> [column]). */
    async function columnsNow(db) {
        const left = new Map();
        for (const [table, list] of Object.entries(columns)) {
            const [rows] = await db.query('SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN (?)', [table, list]);
            if (rows.length) left.set(table, list.filter((c) => rows.some((r) => r.name === c)));
        }
        return left;
    }

    async function refuseWhileWritten(db, known) {
        const [[up]] = await db.query("SELECT VARIABLE_VALUE AS s FROM information_schema.GLOBAL_STATUS WHERE VARIABLE_NAME = 'UPTIME'");
        const s = Number(up?.s) || 0;
        if (s < DAY) throw refuse(`the database started ${Math.floor(s / 3600)} hours ago, too short to say that nothing writes to these tables. Run this again when it has been up for a day.`);
        const [rows] = await db.query(
            `SELECT t.TABLE_NAME AS name, t.UPDATE_TIME AS written, COALESCE(s.ROWS_CHANGED, 0) AS changed
               FROM information_schema.TABLES t
               LEFT JOIN information_schema.TABLE_STATISTICS s ON s.TABLE_SCHEMA = t.TABLE_SCHEMA AND s.TABLE_NAME = t.TABLE_NAME
              WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME IN (?)`, [tables]);
        const written = rows.filter((r) => (r.written || Number(r.changed)) && !known.includes(r.name));
        if (written.length) throw refuse(`written to since the database started ${Math.floor(s / DAY)} days ago: ${written.map((r) => `${r.name} (${Number(r.changed) || 'some'} rows)`).join(', ')}`);
    }

    /** Every check from the head of this file; changes nothing. Returns what would go, as tablesNow does. */
    async function checkBeforeDrop(db, { backup, known = [] } = {}) {
        const now = await tablesNow(db);
        if (!now.size) return now;
        await refuseWhileWritten(db, known);
        const [others] = await db.query(
            `SELECT DISTINCT TABLE_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
              WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IN (?) AND TABLE_NAME NOT IN (?)`, [tables, tables]);
        if (others.length) throw refuse(`other tables have foreign keys into these: ${others.map((r) => r.name).join(', ')}`);
        if (!backup) throw refuse('name the backup with --backup=<file>');
        let saved;
        try { saved = dumpedRows(backup); } catch (err) { throw refuse(`${backup} is not a whole backup: ${err.message}`); }
        const missing = [...now].filter(([name, n]) => saved.get(name) !== n);
        if (missing.length) throw refuse(`${backup} does not hold what the tables hold now: ${missing.map(([name, n]) => `${name} (${saved.get(name) ?? 'none'} of ${n} rows)`).join(', ')}`);
        return now;
    }

    /** The checks, then the drop. Returns the names of the tables that went, and of the columns as table.column. */
    async function dropTables(db, options) {
        const names = [...(await checkBeforeDrop(db, options)).keys()], gone = [];
        for (const name of names.filter((n) => tables.includes(n))) { await db.query(`DROP TABLE \`${name}\``); gone.push(name); }
        for (const [table, list] of await columnsNow(db)) {
            await db.query(`ALTER TABLE \`${table}\` ${list.map((c) => `DROP COLUMN \`${c}\``).join(', ')}`);
            gone.push(...list.map((c) => `${table}.${c}`));
        }
        await db.query('DELETE FROM data_retention_policy WHERE table_name IN (?)', [tables]);
        await db.query('INSERT IGNORE INTO migrations (name) VALUES (?)', [script]);
        return gone;
    }

    /** Dumps the tables that are still there into a new file. The sign-in goes through a private option file, never the command line. */
    async function writeBackup(db, file, { env = process.env, dump = 'mariadb-dump' } = {}) {
        if (fs.existsSync(file)) throw refuse(`${file} is there already; name a new file`);
        const names = [...(await tablesNow(db)).keys()];
        if (!names.length) throw refuse('none of these tables is left');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const options = path.join(fs.existsSync('/dev/shm') ? '/dev/shm' : os.tmpdir(), `cf-dump-${crypto.randomBytes(8).toString('hex')}.cnf`);
        const part = `${file}.partial`;
        const q = (v) => `"${String(v ?? '').replace(/[\\"]/g, '\\$&')}"`;
        try {
            fs.writeFileSync(options, `[client]\nhost=${q(env.DB_HOST || '127.0.0.1')}\nport=${Number(env.DB_PORT) || 3306}\nuser=${q(env.DB_USER)}\npassword=${q(env.DB_PASSWORD)}\n`, { mode: 0o600, flag: 'wx' });
            const child = spawn(dump, [`--defaults-extra-file=${options}`, '--single-transaction', '--skip-extended-insert', '--hex-blob', '--no-tablespaces',
                '--default-character-set=utf8mb4', env.DB_NAME, ...names], { stdio: ['ignore', 'pipe', 'inherit'] });
            // Both ends have to be through before the clean-up below, or a half file could still appear after it.
            const [ended, written] = await Promise.allSettled([
                new Promise((ok, fail) => { child.on('error', fail); child.on('close', ok); }),
                pipeline(child.stdout, zlib.createGzip(), fs.createWriteStream(part, { mode: 0o640 })),
            ]);
            if (ended.status === 'rejected') throw ended.reason;
            if (ended.value !== 0) throw new Error(`${dump} ended with code ${ended.value}; no backup was made`);
            if (written.status === 'rejected') throw written.reason;
            fs.renameSync(part, file);
        } finally {
            fs.rmSync(options, { force: true });
            fs.rmSync(part, { force: true });
        }
        return dumpedRows(file);
    }

    /** What would go, in words. */
    async function describe(db, now) {
        const lost = [...(await columnsNow(db))].map(([table, list]) => `the columns ${list.join(', ')} of ${table}`);
        const whole = [...now].filter(([name]) => tables.includes(name));
        return [...(whole.length ? [`${whole.length} tables with ${total(new Map(whole))} rows`] : []), ...lost].join(' and ');
    }

    return { checkBeforeDrop, dropTables, writeBackup, describe };
}

async function main({ checkBeforeDrop, dropTables, writeBackup, describe }, args) {
    const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
    const say = (line) => process.stdout.write(`${line}\n`);
    const target = value('write-backup');
    const drop = args.includes('--drop');
    if (target !== undefined && drop) throw refuse('make the backup first; then run this again with --backup=<file> --drop');
    const db = (await import('../../utils/db.js')).default;
    const [[{ name }]] = await db.query('SELECT DATABASE() AS name');
    say(`Database: ${name}`);
    if (target !== undefined) {
        const rows = await writeBackup(db, target);
        say(`Backup: ${target}, ${rows.size} tables, ${total(rows)} rows.`);
    }
    const options = { backup: target ?? value('backup'), known: (value('known-change') || '').split(',').filter(Boolean) };
    if (drop) {
        const gone = await dropTables(db, options);
        say(gone.length ? `Dropped: ${gone.join(', ')}` : 'None of this is left.');
        return;
    }
    const now = await checkBeforeDrop(db, options);
    say(now.size ? `All checks passed: --drop would drop ${await describe(db, now)}. Nothing was changed.` : 'None of this is left.');
}

/** Runs the command line of a script in this folder, when it was started as a program. */
export function runByHand(self, what) {
    if (!process.argv[1] || path.resolve(process.argv[1]) !== fileURLToPath(self)) return;
    main(what, process.argv.slice(2))
        .then(() => process.exit(0))
        .catch((err) => { console.error(err.message); process.exit(1); });
}
