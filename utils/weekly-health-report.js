/*
 * Weekly health report (scripts/weekly-health-report.mjs): the pure parts, so they are unit-tested
 * (tests/weekly-health-report.test.js). Collectors live in the script; everything here takes plain data.
 *
 * Discord embed limits: title 256, description 4096, 25 fields, field name 256, field value 1024, total 6000.
 */

export const LIMITS = { title: 256, description: 4096, fields: 25, fieldName: 256, fieldValue: 1024, total: 6000 };

const COLORS = { ok: 0x2e7d32, warn: 0xef6c00, bad: 0xc62828 };

export function formatBytes(n) {
    if (n == null || !Number.isFinite(Number(n))) return '?';
    const v = Math.abs(Number(n));
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let x = v;
    while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
    const s = `${x >= 100 || i === 0 ? Math.round(x) : x.toFixed(1)} ${units[i]}`;
    return Number(n) < 0 ? `-${s}` : s;
}

export function formatSignedBytes(n) {
    if (n == null) return 'new';
    if (n === 0) return '±0';
    return n > 0 ? `+${formatBytes(n)}` : formatBytes(n);
}

export function truncate(s, max) {
    const str = String(s ?? '');
    return str.length > max ? `${str.slice(0, Math.max(0, max - 1))}…` : str;
}

/**
 * Turn a SQL statement into a digest: literals become ?, IN lists collapse, whitespace collapses.
 * Two statements that differ only in values share a digest.
 */
export function normalizeSql(sql) {
    return String(sql ?? '')
        .replace(/\/\*.*?\*\//gs, ' ')
        .replace(/'(?:[^'\\]|\\.|'')*'/g, '?')
        .replace(/"(?:[^"\\]|\\.)*"/g, '?')
        .replace(/\[(?:email|ip|token|jwt|redacted|hex|blob|query|userinfo|webhook)\]/g, '?')
        .replace(/\b0x[0-9a-f]+\b/gi, '?')
        .replace(/(?<![\w.`])-?\d+(?:\.\d+)?(?![\w`])/g, '?')
        .replace(/\(\s*\?(?:\s*,\s*\?)*\s*\)/g, '(?)')
        .replace(/\bVALUES\s*(?:\(\?\)\s*,?\s*)+/gi, 'VALUES (?) ')
        .replace(/\s+/g, ' ')
        .replace(/\s*;\s*$/, '')
        .trim();
}

/**
 * Parse one MariaDB slow-log entry (a "# User@Host:" block as Alloy ships it).
 * Returns { queryTime, lockTime, rowsExamined, rowsSent, schema, sql } or null.
 */
export function parseSlowEntry(text) {
    const t = String(text ?? '');
    const qt = t.match(/Query_time:\s*([\d.]+)/);
    if (!qt) return null;
    const num = (re) => { const m = t.match(re); return m ? Number(m[1]) : null; };
    const schemaM = t.match(/\bSchema:\s*(\S*)/);
    const sql = t.split('\n')
        .filter((l) => l.trim() && !l.startsWith('#') && !/^SET timestamp=\d+;?$/i.test(l.trim()) && !/^use [`\w]+;?$/i.test(l.trim()))
        .filter((l) => !/^\/\S+mariadbd?, Version:|^Tcp port:|^Time\s+Id\s+Command/i.test(l))
        .join(' ')
        .trim();
    if (!sql) return null;
    return {
        queryTime: Number(qt[1]),
        lockTime: num(/Lock_time:\s*([\d.]+)/),
        rowsSent: num(/Rows_sent:\s*(\d+)/),
        rowsExamined: num(/Rows_examined:\s*(\d+)/),
        schema: schemaM && schemaM[1] ? schemaM[1] : null,
        sql,
    };
}

/**
 * mysqldump's full-table reads (SELECT with the 40001 SQL_NO_CACHE hint, whole table): root's daily off-site staging
 * (offsite-stage.sh) and the weekly db-backup.sh dump. They are slow by design, so the report counts them apart
 * instead of ranking them above the app's own slow queries (on 2026-11-30 they were 43 of the 47 logged).
 */
export function isBackupDump(sql) {
    return /^\s*SELECT\s+\/\*!40001\s+SQL_NO_CACHE\s*\*\//i.test(String(sql ?? ''));
}

/** Group parsed slow entries by (schema, digest); rank by total time. */
export function topSlowQueries(entries, n = 10) {
    const groups = new Map();
    for (const e of entries) {
        if (!e) continue;
        const digest = normalizeSql(e.sql);
        const key = `${e.schema ?? ''}\u0000${digest}`;
        let g = groups.get(key);
        if (!g) { g = { schema: e.schema, digest, count: 0, totalTime: 0, maxTime: 0, rowsExamined: 0 }; groups.set(key, g); }
        g.count++;
        g.totalTime += e.queryTime;
        g.maxTime = Math.max(g.maxTime, e.queryTime);
        g.rowsExamined += e.rowsExamined ?? 0;
    }
    return [...groups.values()]
        .map((g) => ({ ...g, avgTime: g.totalTime / g.count, avgRowsExamined: Math.round(g.rowsExamined / g.count) }))
        .sort((a, b) => b.totalTime - a.totalTime || b.count - a.count)
        .slice(0, n);
}

/** prev/cur: { key: bytes }. Returns rows sorted by absolute growth (new keys first among equals). */
export function diskGrowth(prev, cur) {
    const rows = [];
    for (const [key, bytes] of Object.entries(cur ?? {})) {
        if (bytes == null) continue;
        const before = prev && Object.hasOwn(prev, key) ? prev[key] : null;
        rows.push({ key, bytes, delta: before == null ? null : bytes - before });
    }
    return rows.sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0) || b.bytes - a.bytes);
}

/** Forgejo action tasks -> pass rate over the window. Cancelled and running runs are not failures. */
export function ciPassRate(runs, sinceMs) {
    const r = { total: 0, success: 0, failure: 0, cancelled: 0, other: 0, byWorkflow: {} };
    for (const run of runs ?? []) {
        const t = Date.parse(run.created_at ?? run.run_started_at ?? '');
        if (!Number.isFinite(t) || t < sinceMs) continue;
        const st = String(run.status ?? '');
        const name = run.name ?? run.workflow_id ?? 'ci';
        const w = (r.byWorkflow[name] ??= { success: 0, failure: 0 });
        r.total++;
        if (st === 'success') { r.success++; w.success++; } else if (st === 'failure') { r.failure++; w.failure++; } else if (st === 'cancelled' || st === 'skipped') r.cancelled++;
        else r.other++;
    }
    const decided = r.success + r.failure;
    r.rate = decided ? r.success / decided : null;
    return r;
}

/** "Sat 2026-11-21 08:44:27 UTC" (systemctl show) -> epoch ms, or NaN for "" / "n/a". */
export function parseSystemdTimestamp(s) {
    const m = String(s ?? '').match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?: (UTC|GMT))?/);
    if (!m) return NaN;
    const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number);
    return m[7] ? Date.UTC(y, mo - 1, d, h, mi, se) : new Date(y, mo - 1, d, h, mi, se).getTime();
}

/** Prometheus instant-vector result -> [{ labels, value }] */
export function promVector(result) {
    return (result ?? []).map((s) => ({ labels: s.metric ?? {}, value: Number(s.value?.[1]) })).filter((s) => Number.isFinite(s.value));
}

function pct(x) { return x == null ? 'n/a' : `${Math.round(x * 100)}%`; }

/** Build the one compact embed. `r` is the collected report; any section may be { error }. */
export function buildEmbed(r, { now = new Date() } = {}) {
    let level = 'ok';
    const bump = (l) => { if (l === 'bad' || (l === 'warn' && level === 'ok')) level = l; };
    const fields = [];
    const add = (name, lines, inline = false) => {
        const value = Array.isArray(lines) ? lines.filter(Boolean).join('\n') : String(lines ?? '');
        fields.push({ name: truncate(name, LIMITS.fieldName), value: truncate(value || 'none', LIMITS.fieldValue), inline });
    };
    const unavailable = (s) => `unavailable: ${truncate(s.error, 120)}`;

    // what only the owner can repair (core/pc-helpers-logic.js); nothing to do: no field
    if (r.attention?.error) add('Needs attention', unavailable(r.attention));
    else if (r.attention?.lines?.length) { bump('warn'); add('Needs attention', r.attention.lines); }

    // slow queries
    if (r.slow?.error) add('Slow queries (MariaDB, 7 d)', unavailable(r.slow));
    else {
        const top = r.slow?.top ?? [];
        const lines = top.map((q, i) => `${i + 1}. ${q.count}× ${q.totalTime.toFixed(1)} s (max ${q.maxTime.toFixed(2)} s) \`${truncate(q.digest.replace(/`/g, ''), 62)}\``);
        const dumps = r.slow?.dumps ? ` (+${r.slow.dumps} backup-dump reads, not listed)` : '';
        add(`Slow queries (MariaDB, 7 d): ${r.slow?.entries ?? 0} logged${dumps}`, lines.length ? lines : 'none over 1 s');
    }

    // our own pages (core/page-times.js)
    if (r.pages?.error) add('Slow pages (7 d)', unavailable(r.pages));
    else if (r.pages) {
        const lines = r.pages.worst.map((p) => `${truncate(p.route, 70)}: ${p.very || p.slow}× over ${p.very ? 3 : 1} s of ${p.requests}, longest ${(p.max / 1000).toFixed(1)} s`);
        add(`Slow pages (7 d): ${r.pages.very} of ${r.pages.requests} answers over 3 s`, lines.length ? lines : 'none over 1 s');
    }

    // disk
    if (r.disk?.error) add('Disk growth', unavailable(r.disk));
    else {
        const lines = [];
        if (r.disk?.root) {
            const { used, size } = r.disk.root;
            const share = size ? used / size : 0;
            if (share > 0.85) bump('bad'); else if (share > 0.75) bump('warn');
            lines.push(`/: ${formatBytes(used)} of ${formatBytes(size)} (${pct(share)})${r.disk.rootDelta != null ? `, ${formatSignedBytes(r.disk.rootDelta)} this week` : ''}`);
        }
        for (const row of (r.disk?.dirs ?? []).slice(0, 7)) lines.push(`${row.key}: ${formatBytes(row.bytes)} (${formatSignedBytes(row.delta)})`);
        add('Disk growth (week)', lines);
    }
    if (r.db?.error) add('Databases', unavailable(r.db));
    else add('Databases (week)', (r.db?.rows ?? []).slice(0, 6).map((row) => `${row.key}: ${formatBytes(row.bytes)} (${formatSignedBytes(row.delta)})`));

    // backups
    if (r.backups?.error) { bump('warn'); add('Backups', unavailable(r.backups)); } else {
        const age = (h) => (h < 48 ? `${Math.round(h)} h` : `${Math.round(h / 24)} d`);
        const day = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
        const lines = (r.backups?.units ?? []).map((u) => {
            // No result since boot: systemd keeps a service's last result only until a reboot, but the timer's
            // last trigger survives (Persistent=). Within maxAgeH that is a run whose result was lost, not a miss;
            // a timer that has never fired but is due within maxAgeH is a new job, not a failure.
            if (u.result == null && u.lastTriggerH != null && (!u.maxAgeH || u.lastTriggerH <= u.maxAgeH)) {
                return `ℹ️ ${u.label}: last started ${age(u.lastTriggerH)} ago (result not kept across the reboot)${u.nextRunMs ? `, next ${day(u.nextRunMs)}` : ''}`;
            }
            if (u.result == null && u.lastTriggerH == null && u.nextRunMs && (!u.maxAgeH || u.nextRunMs - now.getTime() <= u.maxAgeH * 3600_000)) {
                return `⏳ ${u.label}: first run due ${day(u.nextRunMs)}`;
            }
            const ok = u.result === 'success' && (u.status === 0 || u.status == null);
            const stale = u.maxAgeH && u.ageH != null && u.ageH > u.maxAgeH;
            if (!ok) bump('bad'); else if (stale) bump('warn');
            return `${ok ? (stale ? '⚠️' : '✅') : '❌'} ${u.label}: ${u.result ?? 'never ran'}${u.ageH != null ? `, ${u.ageH < 48 ? `${Math.round(u.ageH)} h` : `${Math.round(u.ageH / 24)} d`} ago` : ''}${stale ? ' (overdue)' : ''}`;
        });
        if (r.backups?.dbDump) lines.push(`CertiFried DB dump: ${r.backups.dbDump}`);
        add('Backups', lines);
    }

    // security
    add('AIDE / CrowdSec', [r.security?.aide ?? 'AIDE: skipped', r.security?.crowdsec ?? 'CrowdSec: skipped'], false);

    // errors
    if (r.logErrors?.error) add('Errors in logs (7 d)', unavailable(r.logErrors));
    else {
        const apps = (r.logErrors?.apps ?? []).slice(0, 8).map((a) => `${a.name}: ${a.count}${a.prev != null ? ` (prev ${a.prev})` : ''}`);
        const extra = [];
        if (r.logErrors?.nginx5xx?.length) extra.push(`nginx 5xx: ${r.logErrors.nginx5xx.slice(0, 4).map((v) => `${v.name} ${v.count}`).join(', ')}`);
        add('Errors in logs (7 d)', [...apps, ...extra].length ? [...apps, ...extra] : 'none');
    }
    if (r.glitchtip?.error) add('GlitchTip events (7 d)', unavailable(r.glitchtip));
    else add('GlitchTip events (7 d)', (r.glitchtip?.projects ?? []).map((p) => `${p.name}: ${p.count}`).join(', ') || 'none', true);

    // certs
    if (r.certs?.error) add('Certificates', unavailable(r.certs));
    else {
        const lines = (r.certs?.list ?? []).map((c) => {
            if (c.days < 14) bump('bad'); else if (c.days < 25) bump('warn');
            const d = new Date(now.getTime() + c.days * 86400_000).toISOString().slice(0, 10);
            return `${c.days < 14 ? '❌ ' : ''}${c.name}: ${d} (${Math.floor(c.days)} d)`;
        });
        add('Certificates (expiry)', lines);
    }

    // pm2
    if (r.pm2?.error) add('pm2 restarts (7 d)', unavailable(r.pm2));
    else {
        const list = (r.pm2?.list ?? []).filter((p) => p.restarts > 0);
        if (list.some((p) => p.restarts >= 20)) bump('warn');
        add('pm2 restarts (7 d)', list.length ? list.slice(0, 10).map((p) => `${p.name}: ${p.restarts}`).join(', ') : 'none', true);
    }

    // CI
    if (r.ci?.error) add('Forgejo CI (7 d)', unavailable(r.ci), true);
    else {
        const c = r.ci ?? {};
        if (c.rate != null && c.rate < 0.8) bump('warn');
        add('Forgejo CI (7 d)', `${pct(c.rate)} passed (${c.success ?? 0}/${(c.success ?? 0) + (c.failure ?? 0)}; ${c.cancelled ?? 0} cancelled)`, true);
    }

    const embed = {
        title: 'Weekly health report',
        description: truncate(`${r.periodLabel ?? ''}${r.notes?.length ? `\n${r.notes.join('\n')}` : ''}`.trim(), 400),
        color: COLORS[level],
        fields: fields.slice(0, LIMITS.fields),
        footer: { text: 'Logs: monitor.certifriedmultitool.com (Logs folder) · errors.certifriedmultitool.com' },
        timestamp: now.toISOString(),
    };
    return clampEmbed(embed);
}

export function embedSize(e) {
    return (e.title?.length ?? 0) + (e.description?.length ?? 0) + (e.footer?.text?.length ?? 0)
        + (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);
}

/** Trim the longest field values until the embed fits Discord's 6000-character total. */
export function clampEmbed(e, max = LIMITS.total) {
    const out = { ...e, fields: (e.fields ?? []).map((f) => ({ ...f })) };
    let guard = 200;
    while (embedSize(out) > max && guard-- > 0) {
        const f = out.fields.reduce((a, b) => (b.value.length > a.value.length ? b : a), out.fields[0]);
        if (!f || f.value.length < 40) break;
        const lines = f.value.split('\n');
        f.value = lines.length > 2 ? `${lines.slice(0, -2).join('\n')}\n…` : truncate(f.value, Math.floor(f.value.length * 0.8));
    }
    return out;
}

export default { formatBytes, formatSignedBytes, truncate, normalizeSql, parseSlowEntry, topSlowQueries, diskGrowth, ciPassRate, parseSystemdTimestamp, promVector, buildEmbed, clampEmbed, embedSize, LIMITS };
