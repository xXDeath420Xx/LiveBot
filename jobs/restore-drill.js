/*
 * Monthly backup restore drill (2026-11-22).
 *
 * Source: the local weekly dump (all of cert_CertiFriedUtility, mysqldump --single-transaction, gzip, unencrypted,
 * never leaves the server):
 *   local  backups/db_backup_YYYY-MM-DD_HHMM.sql.gz   scripts/db-backup.sh, death's crontab Sundays 03:00 UTC, 4 kept
 * The off-site copies are encrypted with keys this process does not have, by design:
 *   - R2 holds only root's restic repository (restic/). It is verified by restic itself: `restic check
 *     --read-data-subset=5%` every Saturday and a monthly full test restore of every database dump
 *     (/usr/local/sbin/restic-restore-test, root, notifies the owner). The old R2 night folders (backups/, plain
 *     gzip, scripts/backup/r2-offsite.sh) were retired on 2026-11-22, so --source=r2 is refused.
 *   - The workstation pull stores age-encrypted copies; it decrypts and verifies them there, with the owner's key.
 * The drill takes the newest local dump and restores it into a separate scratch database, cert_restore_drill (never
 * production or staging: the name is fixed and checked), then compares it with production and drops it:
 *   1. free space on MariaDB's datadir >= 1.5 x production's size + 5 GB, else abort
 *   2. CREATE DATABASE cert_restore_drill. Without the grant this fails and the drill reports the exact GRANT
 *      needed; it never works around it (no other user, no other database)
 *   3. stream the dump: source -> gunzip (nice 10, ionice idle-ish) -> guard -> mysql client (nice, ionice) into
 *      the scratch database only. The guard throttles to RATE_MB_S of SQL (so production's IO is not swamped) and
 *      stops the restore if the dump would switch database (USE / CREATE DATABASE / DROP DATABASE)
 *   4. compare: table count, the migrations table (count and newest name), and exact row counts of the biggest
 *      tables plus a fixed list. Each table is judged against production at the backup's time: where it has a
 *      created_at-like column, rows created up to the dump's start; otherwise its current count with room for growth
 *   5. DROP DATABASE cert_restore_drill (always, also after a failure)
 * Result: "[RestoreDrill] OK: ..." (info) or "[RestoreDrill] FAILED: <reason>" (error). The Loki rule
 * RestoreDrillFailed (ops/logging/rules/fake/log-alerts.yaml) sends a failure to #server-alerts.
 *
 * Monthly: 3rd of the month 05:20 UTC in the bot process (startRestoreDrill, index.js). On demand:
 *   node scripts/backup/restore-drill.mjs [--source=auto|local|r2] [--rate=8]
 * Tested in tests/restore-drill.test.js.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import cron from 'node-cron';
import logger from '../utils/logger.js';

export const SCRATCH_DB = 'cert_restore_drill';
export const RATE_MB_S = 8;
const LOG = '[RestoreDrill]';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOCAL_DIR = path.join(REPO, 'backups');
const MAJOR_TOP = 12;
const ALWAYS = ['migrations', 'streamers', 'subscriptions', 'custom_bots', 'guild_settings', 'server_backups', 'feed_source_health'];
const TS_COLUMNS = ['created_at', 'timestamp', 'logged_at', 'found_at', 'recorded_at', 'sampled_at', 'captured_at', 'sent_at', 'added_at', 'joined_at'];

// ---------------------------------------------------------------- pure helpers (tested)

/** The scratch database name, refusing anything that could be production or staging. */
export function assertScratchName(name, { prod = process.env.DB_NAME } = {}) {
    if (name !== SCRATCH_DB) throw new Error(`refusing database ${name}: the drill only restores into ${SCRATCH_DB}`);
    if (prod && name === prod) throw new Error('refusing: scratch database name equals production');
    return name;
}

/** The exact grant the database user needs (to show when CREATE DATABASE is refused). */
export function grantNeeded(user = 'cert_CertiFriedDB', host = '127.0.0.1') {
    return `GRANT ALL PRIVILEGES ON \`${SCRATCH_DB}\`.* TO \`${user}\`@\`${host}\`;`;
}

/** db_backup_2026-11-22_0300.sql.gz -> ms (UTC), or null. */
export function localBackupTime(name) {
    const m = String(name).match(/^db_backup_(\d{4})-(\d{2})-(\d{2})_(\d{2})(\d{2})\.sql\.gz$/);
    return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
}

/** Pure: the newest of the candidates { source, at, ... } (null when none). */
export function pickNewest(candidates) {
    return (candidates || []).filter(c => c && Number.isFinite(c.at)).sort((a, b) => b.at - a.at)[0] || null;
}

/** Free bytes needed: 1.5 x production's size (data + index) + 5 GB. */
export function spaceNeeded(prodBytes) {
    return Math.ceil(Number(prodBytes || 0) * 1.5) + 5 * 1024 ** 3;
}

/**
 * Pure: is the restored count of one table plausible? restored = rows in the scratch copy; atBackup = production rows
 * created up to the dump (null when the table has no usable timestamp column); now = production's current count.
 * Rows deleted since the dump (retention) make production smaller; rows added make it bigger.
 */
export function judgeTable({ restored, atBackup = null, now }) {
    const r = Number(restored), n = Number(now);
    if (!Number.isFinite(r)) return { ok: false, why: 'not restored' };
    if (atBackup != null) {
        const a = Number(atBackup);
        if (r < a * 0.95 - 5) return { ok: false, why: `only ${r} rows; production had ${a} rows created before the backup` };
        if (r > Math.max(a, n) * 1.25 + 50) return { ok: false, why: `${r} rows is far more than production ever had (${Math.max(a, n)})` };
        return { ok: true };
    }
    if (r < n * 0.75 - 5) return { ok: false, why: `only ${r} rows; production has ${n} now` };
    if (r > n * 1.5 + 50) return { ok: false, why: `${r} rows; production has only ${n} now` };
    return { ok: true };
}

/**
 * Guard + throttle for the SQL stream: passes bytes through at most `bytesPerSec`, and fails the stream when a
 * statement would leave the scratch database (USE, CREATE/DROP DATABASE at the start of a line).
 */
export function createGuard({ bytesPerSec = RATE_MB_S * 1024 * 1024, sleep = (ms) => new Promise(r => setTimeout(r, ms)) } = {}) {
    const BAD = /(^|\n)\s*(USE\s+`|USE\s+\w|CREATE\s+DATABASE|DROP\s+DATABASE|CREATE\s+SCHEMA|DROP\s+SCHEMA)/i;
    let tail = '';
    let windowStart = Date.now(), windowBytes = 0;
    const stats = { bytes: 0 };
    const t = new Transform({
        async transform(chunk, _enc, cb) {
            try {
                const text = tail + chunk.toString('latin1');
                const m = text.match(BAD);
                if (m) return cb(new Error(`the dump switches database ("${m[2].trim()}..."); restore stopped`));
                tail = text.slice(-64);
                stats.bytes += chunk.length;
                if (bytesPerSec > 0) {
                    windowBytes += chunk.length;
                    const due = (windowBytes / bytesPerSec) * 1000 - (Date.now() - windowStart);
                    if (due > 5) await sleep(due);
                    if (Date.now() - windowStart > 10_000) { windowStart = Date.now(); windowBytes = 0; }
                }
                cb(null, chunk);
            } catch (err) { cb(err); }
        },
    });
    t.stats = stats;
    return t;
}

/** Pure: the drill's one-line summary. */
export function summaryLine(r) {
    if (!r.ok) return `${LOG} FAILED: ${r.reason}`;
    const t = r.tables || {};
    return `${LOG} OK: ${r.backup.source} backup ${r.backup.name} (${new Date(r.backup.at).toISOString()}) restored into ${SCRATCH_DB} in ${r.restoreSeconds}s; `
        + `${t.restored}/${t.prod} tables, migrations ${r.migrations.restored} (newest ${r.migrations.restoredNewest}; production ${r.migrations.prod}), `
        + `${r.checked.length} major tables match; scratch database dropped`;
}

// ---------------------------------------------------------------- backups

function listLocal(dir = LOCAL_DIR) {
    let files = [];
    try { files = fs.readdirSync(dir); } catch { return []; }
    return files.map(f => ({ source: 'local', name: f, path: path.join(dir, f), at: localBackupTime(f) })).filter(c => c.at);
}

/** Sources the drill can restore. 'r2' was the plain R2 night copy, retired 2026-11-22 (see the header). */
export const RETIRED_SOURCES = { r2: 'the R2 night copies (backups/) were retired on 2026-11-22: R2 now holds the encrypted restic repository, which root verifies (weekly restic check, monthly restic-restore-test)' };

export async function findLatestBackup({ source = 'auto', localDir = LOCAL_DIR } = {}) {
    if (RETIRED_SOURCES[source]) return null;
    return pickNewest(listLocal(localDir));
}

function openSource(b) {
    return { stream: fs.createReadStream(b.path, { highWaterMark: 1 << 20 }), proc: null };
}

// ---------------------------------------------------------------- the drill

function dbConfig(env = process.env) {
    return { host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 3306), user: env.DB_USER, password: env.DB_PASSWORD, prod: env.DB_NAME };
}

async function connect(cfg, database) {
    const mysql = (await import('mysql2/promise')).default;
    return mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database, multipleStatements: false, connectTimeout: 15_000, jsonStrings: true });
}

/** Exact COUNT(*), bounded so one huge table cannot hold the drill (or production) for long. */
async function countRows(conn, table, where = '', args = []) {
    const [[r]] = await conn.query(`SET STATEMENT max_statement_time=300 FOR SELECT COUNT(*) AS n FROM \`${table}\` ${where}`, args);
    return Number(r.n);
}

async function tsColumn(conn, schema, table) {
    const [cols] = await conn.query(
        `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND DATA_TYPE IN ('datetime','timestamp')`, [schema, table]);
    const have = new Set(cols.map(x => x.c));
    return TS_COLUMNS.find(c => have.has(c)) || null;
}

async function restoreInto(b, cfg, { rateMBs = RATE_MB_S } = {}) {
    // client options in a 0600 file, never argv or the environment
    const cnf = path.join(os.tmpdir(), `cf-drill-${process.pid}-${Date.now()}.cnf`);
    fs.writeFileSync(cnf, `[client]\nhost=${cfg.host}\nport=${cfg.port}\nuser=${cfg.user}\npassword="${String(cfg.password).replace(/(["\\])/g, '\\$1')}"\n`, { mode: 0o600 });
    const { stream, proc: src } = openSource(b);
    const gunzip = spawn('nice', ['-n', '10', 'ionice', '-c2', '-n7', 'pigz', '-dc'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const mysqlArgs = [`--defaults-extra-file=${cnf}`, '--default-character-set=utf8mb4', '--max-allowed-packet=1G',
        '--init-command=SET SESSION foreign_key_checks=0, unique_checks=0', assertScratchName(SCRATCH_DB, { prod: cfg.prod })];
    const mysql = spawn('nice', ['-n', '10', 'ionice', '-c2', '-n7', 'mysql', ...mysqlArgs], { stdio: ['pipe', 'ignore', 'pipe'] });
    let mysqlErr = '', gzErr = '';
    mysql.stderr.on('data', d => { mysqlErr += d; });
    gunzip.stderr.on('data', d => { gzErr += d; });
    const exited = (p) => new Promise((resolve) => p.on('close', (code) => resolve(code)));
    const mysqlDone = exited(mysql), gzDone = exited(gunzip);
    const guard = createGuard({ bytesPerSec: rateMBs * 1024 * 1024 });
    const t0 = Date.now();
    try {
        await Promise.all([pipeline(stream, gunzip.stdin), pipeline(gunzip.stdout, guard, mysql.stdin)]);
    } catch (err) {
        for (const p of [mysql, gunzip, src]) try { p?.kill('SIGTERM'); } catch { /* gone */ }
        throw new Error(`${err.message}${mysqlErr ? `; mysql: ${mysqlErr.trim().split('\n').pop().slice(0, 200)}` : ''}${gzErr ? `; gunzip: ${gzErr.trim().slice(0, 120)}` : ''}`);
    } finally {
        try { fs.unlinkSync(cnf); } catch { /* removed */ }
    }
    const [mc, gc] = await Promise.all([mysqlDone, gzDone]);
    if (gc !== 0) throw new Error(`gunzip exited ${gc}: ${gzErr.trim().slice(0, 200)}`);
    if (mc !== 0) throw new Error(`mysql exited ${mc}: ${mysqlErr.trim().split('\n').pop()?.slice(0, 300)}`);
    return { seconds: Math.round((Date.now() - t0) / 1000), sqlBytes: guard.stats.bytes };
}

/**
 * The whole drill. Never throws; resolves { ok, reason?, backup, ... } and logs the one-line result.
 * @param {{ source?: 'auto'|'local'|'r2', rateMBs?: number, env?: object, log?: object }} o
 */
export async function runRestoreDrill({ source = 'auto', rateMBs = RATE_MB_S, env = process.env, log = logger } = {}) {
    const cfg = dbConfig(env);
    const result = { ok: false, startedAt: new Date().toISOString(), backup: null, checked: [], mismatches: [] };
    let admin = null, scratch = null, created = false;
    const fail = (reason) => { result.ok = false; result.reason = reason; return result; };
    try {
        if (!cfg.user || !cfg.prod) return fail('DB_USER / DB_NAME are not set');
        assertScratchName(SCRATCH_DB, { prod: cfg.prod });
        if (RETIRED_SOURCES[source]) return fail(`source ${source} is retired: ${RETIRED_SOURCES[source]}`);
        const b = await findLatestBackup({ source });
        if (!b) return fail(`no backup found (source ${source}; the weekly dump is scripts/db-backup.sh, Sundays 03:00 UTC)`);
        result.backup = { source: b.source, name: b.name, at: b.at };
        const st = fs.statSync(b.path);
        if (st.size < 1024 * 1024) return fail(`backup ${b.name} is only ${st.size} bytes`);
        result.backup.bytes = st.size;

        admin = await connect(cfg, cfg.prod);
        const [[size]] = await admin.query(
            `SELECT SUM(DATA_LENGTH + INDEX_LENGTH) AS bytes, COUNT(*) AS tables FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`, [cfg.prod]);
        const [[dd]] = await admin.query('SELECT @@datadir AS d');
        let free = null;
        for (const p of [dd.d, '/var/lib']) { try { const s = fs.statfsSync(p); free = Number(s.bavail) * Number(s.bsize); break; } catch { /* next */ } }
        const need = spaceNeeded(size.bytes);
        result.disk = { freeBytes: free, neededBytes: need, datadir: dd.d };
        if (free == null) return fail(`cannot read free space of ${dd.d}`);
        if (free < need) return fail(`not enough free disk on ${dd.d}: ${(free / 1024 ** 3).toFixed(1)} GB free, ${(need / 1024 ** 3).toFixed(1)} GB needed`);

        // a scratch copy left by an interrupted drill
        const [[exists]] = await admin.query('SELECT COUNT(*) AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [SCRATCH_DB]);
        if (Number(exists.n)) await admin.query(`DROP DATABASE \`${assertScratchName(SCRATCH_DB, { prod: cfg.prod })}\``);
        try {
            await admin.query(`CREATE DATABASE \`${assertScratchName(SCRATCH_DB, { prod: cfg.prod })}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
            created = true;
        } catch (err) {
            if (err.code === 'ER_DBACCESS_DENIED_ERROR' || err.errno === 1044) {
                const [[me]] = await admin.query('SELECT CURRENT_USER() AS u');
                const [u, h] = String(me.u).split('@');
                return fail(`the database user ${me.u} may not create ${SCRATCH_DB}. Run as root: ${grantNeeded(u, h)}`);
            }
            throw err;
        }

        const r = await restoreInto(b, cfg, { rateMBs });
        result.restoreSeconds = r.seconds;
        result.sqlBytes = r.sqlBytes;

        scratch = await connect(cfg, SCRATCH_DB);
        const [[rt]] = await scratch.query('SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [SCRATCH_DB]);
        result.tables = { restored: Number(rt.n), prod: Number(size.tables) };
        if (result.tables.restored < result.tables.prod * 0.97 - 2) return fail(`only ${result.tables.restored} of ${result.tables.prod} tables restored`);

        const mig = async (c) => { const [[m]] = await c.query('SELECT COUNT(*) AS n, MAX(name) AS newest FROM migrations'); return m; };
        const [pm, sm] = [await mig(admin), await mig(scratch).catch(() => null)];
        if (!sm) return fail('the restored copy has no migrations table');
        result.migrations = { prod: Number(pm.n), prodNewest: pm.newest, restored: Number(sm.n), restoredNewest: sm.newest };
        if (result.migrations.restored > result.migrations.prod || result.migrations.restored < result.migrations.prod - 20) {
            return fail(`migrations: restored copy has ${result.migrations.restored}, production ${result.migrations.prod}`);
        }

        const [big] = await admin.query(
            `SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY DATA_LENGTH + INDEX_LENGTH DESC LIMIT ${MAJOR_TOP}`, [cfg.prod]);
        const [present] = await admin.query(`SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (?)`, [cfg.prod, ALWAYS]);
        const tables = [...new Set([...big.map(x => x.t), ...present.map(x => x.t)])];
        const atIso = new Date(b.at).toISOString().slice(0, 19).replace('T', ' ');
        for (const t of tables) {
            const row = { table: t };
            try {
                row.restored = await countRows(scratch, t);
                row.now = await countRows(admin, t);
                const col = await tsColumn(admin, cfg.prod, t);
                if (col) { row.column = col; row.atBackup = await countRows(admin, t, `WHERE \`${col}\` <= ?`, [atIso]); }
            } catch (err) { row.error = err.message; }
            const j = row.error ? { ok: false, why: row.error } : judgeTable(row);
            row.ok = j.ok;
            if (!j.ok) { row.why = j.why; result.mismatches.push(row); }
            result.checked.push(row);
            await new Promise(r => setTimeout(r, 200));   // let production breathe between scans
        }
        if (result.mismatches.length) return fail(`row counts off in ${result.mismatches.length} table(s): ${result.mismatches.map(m => `${m.table} (${m.why})`).join('; ').slice(0, 600)}`);
        result.ok = true;
        return result;
    } catch (err) {
        return fail(String(err?.message || err).slice(0, 500));
    } finally {
        try { await scratch?.end(); } catch { /* closed */ }
        if (created || result.backup) {
            try {
                const c = admin || await connect(cfg, cfg.prod);
                const [[exists]] = await c.query('SELECT COUNT(*) AS n FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [SCRATCH_DB]);
                if (Number(exists.n)) await c.query(`DROP DATABASE \`${assertScratchName(SCRATCH_DB, { prod: cfg.prod })}\``);
                result.dropped = true;
                if (c !== admin) await c.end();
            } catch (err) {
                result.dropped = false;
                if (result.ok) { result.ok = false; result.reason = `restored and checked, but ${SCRATCH_DB} could not be dropped: ${err.message}`; }
            }
        }
        try { await admin?.end(); } catch { /* closed */ }
        result.finishedAt = new Date().toISOString();
        const line = summaryLine(result);
        const meta = { category: 'backup', backup: result.backup?.name || null, backup_source: result.backup?.source || null,
            restore_s: result.restoreSeconds ?? null, tables: result.tables ? `${result.tables.restored}/${result.tables.prod}` : null,
            checked: result.checked.length, mismatches: result.mismatches.length };
        if (result.ok) log.info(line, meta); else log.error(line, meta);
    }
}

let task = null;
let running = false;
export function startRestoreDrill() {
    if (task || process.env.RESTORE_DRILL === '0') return;
    task = cron.schedule('20 5 3 * *', async () => {
        if (running) return;
        running = true;
        try { await runRestoreDrill(); } finally { running = false; }
    }, { timezone: 'UTC' });
}
export function stopRestoreDrill() { task?.stop(); task = null; }
