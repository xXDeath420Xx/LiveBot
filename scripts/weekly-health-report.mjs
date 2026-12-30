#!/usr/bin/env node
/*
 * Weekly health report -> one embed in the private #server-alerts channel (Mondays 08:00 UTC, death's crontab):
 *   0 8 * * 1 /usr/local/bin/node /home/death/CertiFriedUtility/scripts/weekly-health-report.mjs >> /home/death/logging/state/weekly-report.log 2>&1
 *
 *   --dry-run   collect and print the embed JSON, post nothing, keep the stored snapshot
 *
 * Runs as death without root. Sources: Loki (127.0.0.1:3100: MariaDB slow log, log error counts, journald),
 * Prometheus (127.0.0.1:9090: certs, pm2 restarts, root filesystem), du, information_schema through the apps' own
 * DB users, what only the owner can repair (core/pc-helpers-logic.js), systemctl show (backup units), GlitchTip's Postgres via docker exec (read-only SELECT), Forgejo API.
 * Each section fails on its own ("unavailable: ...") instead of failing the report.
 * The webhook URL is read from a mode-600 file and never printed.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { redactText } from '../utils/error-tracking-scrub.js';
import { loadPageTimes } from '../core/page-times.js';
import { ROWS, attentionFrom, lineOf } from '../core/pc-helpers-logic.js';
import { parseSlowEntry, topSlowQueries, isBackupDump, diskGrowth, ciPassRate, promVector, buildEmbed, parseSystemdTimestamp } from '../utils/weekly-health-report.js';

const run = promisify(execFile);
const DAY = 86400_000;
const WEEK = 7 * DAY;

const CFG = {
    loki: process.env.LOKI_URL || 'http://127.0.0.1:3100',
    prom: process.env.PROM_URL || 'http://127.0.0.1:9090',
    forgejo: process.env.FORGEJO_API || 'http://127.0.0.1:3300/api/v1',
    repo: process.env.FORGEJO_REPO || 'certifried/CertiFriedUtility',
    forgejoTokenFile: process.env.FORGEJO_TOKEN_FILE || path.join(os.homedir(), '.config/forgejo/token'),
    webhookFile: process.env.WEEKLY_REPORT_WEBHOOK_FILE || '/home/death/logging/secrets/discord-webhook.url',
    stateFile: process.env.WEEKLY_REPORT_STATE || path.join(os.homedir(), '.local/state/certifried-weekly-report/last.json'),
    dbEnvFiles: (process.env.WEEKLY_DB_ENV_FILES || '/home/death/CertiFriedUtility/.env,/home/death/YourMafia/v3/.env').split(',').filter(Boolean),
    dirs: (process.env.WEEKLY_DISK_DIRS || [
        '/home/death/CertiFriedUtility', '/var/lib/certifried', '/home/death/certifried-data', '/home/death/YourMafia',
        '/home/death/havendock', '/home/death/OregonTrailBot', '/srv/windrose', '/home/death/logging/data', '/home/death/backups',
    ].join(',')).split(',').filter(Boolean),
    dumpDir: '/home/death/CertiFriedUtility/backups',
    glitchtipContainer: process.env.GLITCHTIP_PG_CONTAINER || 'mon-gt-postgres',
    backupUnits: [
        // root's daily staging for the PC pull: extras (YourMafia DBs, mail, Mongo) and the encrypted system set
        // (the rest of the server; replaced the Cloudflare R2 restic copy on 2026-12-14)
        { unit: 'offsite-stage', label: 'off-site staging (PC pull)', maxAgeH: 30 },
        { unit: 'mongo-backup', label: 'MongoDB dump', maxAgeH: 30 },
    ],
};

const errMsg = (e) => redactText(e?.message ?? String(e), 160);
async function section(fn) { try { return await fn(); } catch (e) { return { error: errMsg(e) }; } }

async function getJson(url, opts = {}) {
    const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeout ?? 60_000) });
    if (!r.ok) throw new Error(`${new URL(url).pathname} HTTP ${r.status}`);
    return r.json();
}

// ---------------------------------------------------------------- Loki / Prometheus

async function lokiInstant(query, at = Date.now()) {
    const u = new URL('/loki/api/v1/query', CFG.loki);
    u.searchParams.set('query', query);
    u.searchParams.set('time', String(at * 1e6));
    const j = await getJson(u, { timeout: 120_000 });
    return promVector(j.data?.result);
}

/** All log lines for a selector in [start, end], newest first, paged backwards. */
async function lokiLines(query, start, end, { pageSize = 5000, maxPages = 20 } = {}) {
    const out = [];
    let cursor = end * 1e6;
    for (let page = 0; page < maxPages; page++) {
        const u = new URL('/loki/api/v1/query_range', CFG.loki);
        u.searchParams.set('query', query);
        u.searchParams.set('start', String(start * 1e6));
        u.searchParams.set('end', String(cursor));
        u.searchParams.set('limit', String(pageSize));
        u.searchParams.set('direction', 'backward');
        const j = await getJson(u, { timeout: 120_000 });
        const vals = (j.data?.result ?? []).flatMap((s) => s.values ?? []);
        if (!vals.length) break;
        let oldest = Infinity;
        for (const [ts, line] of vals) { out.push(line); oldest = Math.min(oldest, Number(ts)); }
        if (vals.length < pageSize) break;
        cursor = oldest - 1;
    }
    return out;
}

async function promQuery(query) {
    const u = new URL('/api/v1/query', CFG.prom);
    u.searchParams.set('query', query);
    const j = await getJson(u);
    return promVector(j.data?.result);
}

// ---------------------------------------------------------------- sections

async function slowQueries(now) {
    const lines = await lokiLines('{job="mariadb-slow"} |= "Query_time"', now - WEEK, now);
    const all = lines.map(parseSlowEntry).filter(Boolean);
    const entries = all.filter((e) => !isBackupDump(e.sql));
    return { entries: entries.length, dumps: all.length - entries.length, top: topSlowQueries(entries, 10) };
}

async function duBytes(dir) {
    try {
        const { stdout } = await run('nice', ['-n', '19', 'du', '-sxb', dir], { timeout: 600_000, maxBuffer: 1 << 20 });
        return Number(stdout.split('\t')[0]);
    } catch (e) {
        // du exits 1 on unreadable subdirectories but still prints the total of what it could read
        const n = Number(String(e.stdout ?? '').split('\t')[0]);
        return Number.isFinite(n) && n > 0 ? n : null;
    }
}

async function disk(prev) {
    const cur = {};
    for (const d of CFG.dirs) if (fs.existsSync(d)) cur[d] = await duBytes(d);
    const [avail] = await promQuery('node_filesystem_avail_bytes{mountpoint="/"}');
    const [size] = await promQuery('node_filesystem_size_bytes{mountpoint="/"}');
    const root = size && avail ? { size: size.value, used: size.value - avail.value } : null;
    return {
        snapshot: cur,
        root,
        rootDelta: root && prev?.rootUsed != null ? root.used - prev.rootUsed : null,
        dirs: diskGrowth(prev?.dirs, cur),
    };
}

function readEnv(file) {
    const out = {};
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
        if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
    return out;
}

/** A connection with the DB user of an app's .env, or null when it has none. */
async function connect(file) {
    if (!fs.existsSync(file)) return null;
    const env = readEnv(file);
    const user = env.DB_USER || env.DB_USERNAME;
    if (!user || !env.DB_PASSWORD) return null;
    const mysql = (await import('mysql2/promise')).default;
    return mysql.createConnection({ host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 3306), user, password: env.DB_PASSWORD, database: env.DB_NAME, timezone: '+00:00', connectTimeout: 10_000 });
}

/** What only the owner can repair: the lines that are also in the owner console. */
async function attention(now) {
    const conn = await connect(CFG.dbEnvFiles[0]);
    if (!conn) return { lines: [] };
    try {
        const [rows] = await conn.query(ROWS);
        return { lines: attentionFrom(rows, now).map((a) => lineOf(a, (d) => `<t:${Math.floor(d / 1000)}:f>`)) };
    } finally { await conn.end().catch(() => {}); }
}

async function databases(prev) {
    const sizes = {};
    const problems = [];
    for (const file of CFG.dbEnvFiles) {
        let conn;
        try {
            conn = await connect(file);
            if (!conn) continue;
            const [rows] = await conn.query(`SELECT table_schema AS s, SUM(data_length + index_length) AS b FROM information_schema.tables
                WHERE table_schema NOT IN ('information_schema','performance_schema','mysql','sys') GROUP BY table_schema`);
            for (const r of rows) sizes[r.s] = Number(r.b);
        } catch (e) {
            problems.push(`${path.basename(path.dirname(file))}: ${errMsg(e)}`);
        } finally {
            await conn?.end().catch(() => {});
        }
    }
    if (!Object.keys(sizes).length && problems.length) throw new Error(problems.join('; '));
    return { snapshot: sizes, rows: diskGrowth(prev?.db, sizes) };
}

async function slowPages() {
    const env = readEnv(CFG.dbEnvFiles.find((f) => /CertiFriedUtility/.test(f) && fs.existsSync(f)));
    const conn = await (await import('mysql2/promise')).default.createConnection({ host: env.DB_HOST || '127.0.0.1', port: Number(env.DB_PORT || 3306), user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME, connectTimeout: 10_000 });
    try { return await loadPageTimes(conn, { days: 7, limit: 5 }); } finally { await conn.end().catch(() => {}); }
}

async function systemdShow(unit, props) {
    const { stdout } = await run('systemctl', ['show', unit, '--no-pager', ...props.map((p) => `-p${p}`)], { timeout: 10_000 });
    return Object.fromEntries(stdout.trim().split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

async function backups(now) {
    const units = [];
    for (const b of CFG.backupUnits) {
        const s = await systemdShow(`${b.unit}.service`, ['Result', 'ExecMainStatus', 'ExecMainExitTimestamp', 'LoadState']);
        if (s.LoadState === 'not-found') { units.push({ ...b, result: 'unit not found' }); continue; }
        const exit = parseSystemdTimestamp(s.ExecMainExitTimestamp);
        let timer = {};
        if (!Number.isFinite(exit)) {   // no run since boot: ask the timer (its last trigger survives reboots)
            try { timer = await systemdShow(`${b.unit}.timer`, ['LastTriggerUSec', 'NextElapseUSecRealtime']); } catch { timer = {}; }
        }
        const lastTrigger = parseSystemdTimestamp(timer.LastTriggerUSec);
        const nextRun = parseSystemdTimestamp(timer.NextElapseUSecRealtime);
        units.push({
            ...b,
            lastTriggerH: Number.isFinite(lastTrigger) ? (now - lastTrigger) / 3600_000 : null,
            nextRunMs: Number.isFinite(nextRun) ? nextRun : null,
            result: Number.isFinite(exit) ? s.Result : null,
            status: s.ExecMainStatus === '' ? null : Number(s.ExecMainStatus),
            ageH: Number.isFinite(exit) ? (now - exit) / 3600_000 : null,
        });
    }
    let dbDump = null;
    try {
        const dumps = fs.readdirSync(CFG.dumpDir).filter((f) => /^db_backup_.*\.sql\.gz$/.test(f))
            .map((f) => ({ f, t: fs.statSync(path.join(CFG.dumpDir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
        dbDump = dumps.length ? `${Math.round((now - dumps[0].t) / DAY)} d old (${dumps.length} kept)` : 'none yet (weekly, Sundays 03:00)';
    } catch { dbDump = null; }
    return { units, dbDump };
}

async function security(now) {
    const out = {};
    try {
        const aide = await lokiLines('{job="journal", unit=~"dailyaidecheck.*|aide.*"}', now - WEEK, now, { maxPages: 1 });
        const diff = aide.filter((l) => /found differences|changed entries|added entries|removed entries/i.test(l)).length;
        out.aide = aide.length ? `AIDE: ${aide.length} journal lines, ${diff ? `${diff} difference reports` : 'no differences reported'}` : 'AIDE: skipped (its reports are root-only)';
    } catch { out.aide = 'AIDE: skipped (Loki unavailable)'; }
    try {
        const cs = await lokiLines('{job="journal", unit=~"crowdsec.*"}', now - WEEK, now, { maxPages: 2 });
        const bans = cs.filter((l) => /performed .* ban|ban on/i.test(l)).length;
        out.crowdsec = cs.length ? `CrowdSec: ${cs.length} journal lines, ${bans} bans logged` : 'CrowdSec: skipped (logs and cscli are root-only)';
    } catch { out.crowdsec = 'CrowdSec: skipped (Loki unavailable)'; }
    return out;
}

async function logErrors(now) {
    const q = (w, off) => `sum by (app) (count_over_time({level="error", app=~".+"}[${w}]${off ? ` offset ${off}` : ''}))`;
    const [cur, prev, ngx] = await Promise.all([
        lokiInstant(q('7d'), now),
        lokiInstant(q('7d', '7d'), now).catch(() => []),
        lokiInstant('sum by (vhost) (count_over_time({job="nginx", kind="access", status_class="5xx"}[7d]))', now).catch(() => []),
    ]);
    const prevMap = Object.fromEntries(prev.map((p) => [p.labels.app, p.value]));
    return {
        apps: cur.map((c) => ({ name: c.labels.app, count: c.value, prev: prevMap[c.labels.app] ?? null })).sort((a, b) => b.count - a.count),
        nginx5xx: ngx.map((v) => ({ name: v.labels.vhost, count: v.value })).sort((a, b) => b.count - a.count),
    };
}

async function glitchtip() {
    const sql = "SELECT p.slug, COALESCE(SUM(s.count),0) FROM projects_project p LEFT JOIN projects_issueeventprojecthourlystatistic s "
        + "ON s.project_id = p.id AND s.date > now() - interval '7 days' GROUP BY p.slug ORDER BY 2 DESC, 1";
    const { stdout } = await run('docker', ['exec', CFG.glitchtipContainer, 'sh', '-c', 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F "|" -v ON_ERROR_STOP=1 -c "$0"', sql], { timeout: 30_000 });
    return { projects: stdout.trim().split('\n').filter(Boolean).map((l) => { const [name, n] = l.split('|'); return { name, count: Number(n) }; }) };
}

async function certs() {
    const v = await promQuery('tls_cert_expiry_days');
    return { list: v.map((c) => ({ name: c.labels.cert, days: c.value })).sort((a, b) => a.days - b.days) };
}

async function pm2() {
    const v = await promQuery('round(increase(pm2_app_restarts[7d]))');
    return { list: v.map((p) => ({ name: p.labels.name, restarts: p.value })).sort((a, b) => b.restarts - a.restarts) };
}

async function ci(now) {
    const token = fs.readFileSync(CFG.forgejoTokenFile, 'utf8').trim();
    const runs = [];
    for (let page = 1; page <= 20; page++) {
        const j = await getJson(`${CFG.forgejo}/repos/${CFG.repo}/actions/tasks?limit=50&page=${page}`, { headers: { Authorization: `token ${token}` } });
        const batch = j.workflow_runs ?? [];
        runs.push(...batch);
        if (batch.length < 50 || batch.some((r) => Date.parse(r.created_at) < now - WEEK)) break;
    }
    return ciPassRate(runs, now - WEEK);
}

// ---------------------------------------------------------------- main

export async function collect(now = Date.now()) {
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(CFG.stateFile, 'utf8')); } catch { prev = null; }
    const [att, slow, pages, diskR, db, bk, sec, le, gt, ce, p2, c] = await Promise.all([
        section(() => attention(now)),
        section(() => slowQueries(now)),
        section(() => slowPages()),
        section(() => disk(prev)),
        section(() => databases(prev)),
        section(() => backups(now)),
        section(() => security(now)),
        section(() => logErrors(now)),
        section(() => glitchtip()),
        section(() => certs()),
        section(() => pm2()),
        section(() => ci(now)),
    ]);
    const notes = [];
    if (!prev) notes.push('First report: growth figures start next week.');
    const fmt = (t) => new Date(t).toISOString().slice(0, 10);
    return {
        report: { periodLabel: `${fmt(now - WEEK)} to ${fmt(now)} (UTC)`, notes, attention: att, slow, pages, disk: diskR, db, backups: bk, security: sec, logErrors: le, glitchtip: gt, certs: ce, pm2: p2, ci: c },
        snapshot: {
            at: new Date(now).toISOString(),
            dirs: diskR.snapshot ?? prev?.dirs ?? {},
            rootUsed: diskR.root?.used ?? prev?.rootUsed ?? null,
            db: db.snapshot ?? prev?.db ?? {},
        },
    };
}

async function post(embed) {
    const url = fs.readFileSync(CFG.webhookFile, 'utf8').trim();
    if (!/^https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\//.test(url)) throw new Error('webhook file does not hold a Discord webhook URL');
    const r = await fetch(`${url}?wait=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ embeds: [embed], allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`Discord answered HTTP ${r.status}`);
}

async function main() {
    const dry = process.argv.includes('--dry-run');
    const now = Date.now();
    const { report, snapshot } = await collect(now);
    const embed = buildEmbed(report, { now: new Date(now) });
    if (dry) { console.log(JSON.stringify(embed, null, 2)); return; }
    await post(embed);
    fs.mkdirSync(path.dirname(CFG.stateFile), { recursive: true });
    fs.writeFileSync(CFG.stateFile, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    const broken = Object.entries(report).filter(([, v]) => v && typeof v === 'object' && v.error).map(([k]) => k);
    console.log(`${new Date(now).toISOString()} weekly report posted (${embed.fields.length} fields${broken.length ? `; unavailable: ${broken.join(', ')}` : ''})`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) main().catch((e) => { console.error(`${new Date().toISOString()} weekly report failed: ${errMsg(e)}`); process.exit(1); });
