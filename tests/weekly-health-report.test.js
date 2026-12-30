// Weekly health report (utils/weekly-health-report.js, scripts/weekly-health-report.mjs): parsing, ranking, embed limits.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeSql, parseSlowEntry, topSlowQueries, isBackupDump, diskGrowth, ciPassRate, parseSystemdTimestamp,
    promVector, buildEmbed, clampEmbed, embedSize, formatBytes, formatSignedBytes, LIMITS,
} from '../utils/weekly-health-report.js';

const entry = (qt, sql, schema = 'cert_CertiFriedUtility', rows = 1000) => [
    '# User@Host: cert_CertiFriedDB[cert_CertiFriedDB] @ localhost [[ip]]',
    `# Thread_id: 15380  Schema: ${schema}  QC_hit: No`,
    `# Query_time: ${qt}  Lock_time: 0.000040  Rows_sent: 1  Rows_examined: ${rows}`,
    '# Rows_affected: 0  Bytes_sent: 120',
    '# explain: id\tselect_type\ttable\ttype',
    'SET timestamp=1795252005;',
    sql,
    '# Time: 261121  9:00:01',
].join('\n');

test('normalizeSql folds literals, numbers and IN lists', () => {
    assert.equal(
        normalizeSql("SELECT * FROM throne_items WHERE guild_id = '1000000000000200120' AND price > 10.5 AND id IN (1, 2, 3)\n  LIMIT 50;"),
        'SELECT * FROM throne_items WHERE guild_id = ? AND price > ? AND id IN (?) LIMIT ?',
    );
    assert.equal(normalizeSql('INSERT INTO t (a,b) VALUES (1,2),(3,4)'), 'INSERT INTO t (a,b) VALUES (?)');
    assert.equal(normalizeSql('select x from t2 where e = [email]'), 'select x from t2 where e = ?');
    // identifiers with digits are kept
    assert.equal(normalizeSql('SELECT col1 FROM t_2024 WHERE `v2` = 7'), 'SELECT col1 FROM t_2024 WHERE `v2` = ?');
});

test('parseSlowEntry reads the MariaDB slow-log block', () => {
    const e = parseSlowEntry(entry('0.331245', 'SELECT price FROM throne_price_lookup WHERE item = 9;'));
    assert.equal(e.queryTime, 0.331245);
    assert.equal(e.rowsExamined, 1000);
    assert.equal(e.schema, 'cert_CertiFriedUtility');
    assert.equal(e.sql, 'SELECT price FROM throne_price_lookup WHERE item = 9;');
    assert.equal(parseSlowEntry('# Time: 261121  9:00:01'), null);
    assert.equal(parseSlowEntry(''), null);
});

test('topSlowQueries groups by digest and ranks by total time', () => {
    const entries = [
        entry('1.5', 'SELECT * FROM a WHERE id = 1'),
        entry('1.6', 'SELECT * FROM a WHERE id = 2'),
        entry('2.0', 'SELECT * FROM b'),
        entry('9.0', 'SELECT * FROM a WHERE id = 3', 'other_db'),
    ].map(parseSlowEntry);
    const top = topSlowQueries(entries, 10);
    assert.equal(top.length, 3);
    assert.equal(top[0].schema, 'other_db');
    assert.equal(top[1].digest, 'SELECT * FROM a WHERE id = ?');
    assert.equal(top[1].count, 2);
    assert.ok(Math.abs(top[1].totalTime - 3.1) < 1e-9);
    assert.equal(top[1].maxTime, 1.6);
    assert.equal(topSlowQueries(entries, 1).length, 1);
});

test('diskGrowth computes deltas, marks new keys', () => {
    const rows = diskGrowth({ '/a': 100, '/b': 1000 }, { '/a': 600, '/b': 900, '/c': 5 });
    assert.deepEqual(rows.map((r) => [r.key, r.delta]), [['/a', 500], ['/b', -100], ['/c', null]]);
    assert.deepEqual(diskGrowth(null, { '/x': 1 }), [{ key: '/x', bytes: 1, delta: null }]);
});

test('ciPassRate counts only decided runs inside the window', () => {
    const since = Date.parse('2026-11-14T00:00:00Z');
    const runs = [
        { status: 'success', created_at: '2026-11-21T09:00:00Z', name: 'ci' },
        { status: 'failure', created_at: '2026-11-20T09:00:00Z', name: 'ci' },
        { status: 'cancelled', created_at: '2026-11-20T09:00:00Z', name: 'ci' },
        { status: 'running', created_at: '2026-11-21T09:10:00Z', name: 'ci' },
        { status: 'success', created_at: '2026-11-21T09:00:00Z', name: 'scan' },
        { status: 'failure', created_at: '2026-11-01T09:00:00Z', name: 'ci' },
    ];
    const r = ciPassRate(runs, since);
    assert.equal(r.total, 5);
    assert.equal(r.success, 2);
    assert.equal(r.failure, 1);
    assert.equal(r.cancelled, 1);
    assert.ok(Math.abs(r.rate - 2 / 3) < 1e-9);
    assert.equal(ciPassRate([], since).rate, null);
});

test('systemd timestamps and Prometheus vectors parse', () => {
    assert.equal(parseSystemdTimestamp('Sat 2026-11-21 08:44:27 UTC'), Date.UTC(2026, 10, 21, 8, 44, 27));
    assert.ok(Number.isNaN(parseSystemdTimestamp('')));
    assert.ok(Number.isNaN(parseSystemdTimestamp('n/a')));
    assert.deepEqual(promVector([{ metric: { cert: 'x' }, value: [1, '12.5'] }, { metric: {}, value: [1, 'NaN'] }]), [{ labels: { cert: 'x' }, value: 12.5 }]);
});

test('byte formatting', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(5 * 1024 ** 3), '5.0 GB');
    assert.equal(formatSignedBytes(2048), '+2.0 KB');
    assert.equal(formatSignedBytes(-2048), '-2.0 KB');
    assert.equal(formatSignedBytes(null), 'new');
});

function sampleReport(over = {}) {
    return {
        periodLabel: '2026-11-14 to 2026-11-21 (UTC)',
        notes: [],
        slow: { entries: 40, top: topSlowQueries([entry('0.5', 'SELECT 1 FROM t WHERE a = 1')].map(parseSlowEntry)) },
        pages: { requests: 9000, slow: 40, very: 12, worst: [{ route: 'GET /manage/:guildId/audit-logs', requests: 60, mean: 9000, max: 40437, slow: 40, very: 12 }, { route: 'GET /status', requests: 900, mean: 40, max: 1200, slow: 1, very: 0 }] },
        disk: { root: { used: 200 * 1024 ** 3, size: 878 * 1024 ** 3 }, rootDelta: 3 * 1024 ** 3, dirs: [{ key: '/home/death/logging/data', bytes: 2 * 1024 ** 3, delta: 2 * 1024 ** 3 }] },
        db: { rows: [{ key: 'cert_CertiFriedUtility', bytes: 9 * 1024 ** 3, delta: 120 * 1024 ** 2 }] },
        backups: { units: [{ label: 'off-site staging (PC pull)', result: 'success', status: 0, ageH: 5, maxAgeH: 30 }], dbDump: '2 d old (4 kept)' },
        security: { aide: 'AIDE: skipped', crowdsec: 'CrowdSec: skipped' },
        logErrors: { apps: [{ name: 'CertiFriedUtility', count: 120, prev: 90 }], nginx5xx: [{ name: 'certifried', count: 4 }] },
        glitchtip: { projects: [{ name: 'certifried-bot', count: 3 }] },
        certs: { list: [{ name: 'mail.certifriedmultitool.com', days: 89.2 }] },
        pm2: { list: [{ name: 'CertiFriedUtility', restarts: 6 }, { name: 'idle', restarts: 0 }] },
        ci: ciPassRate([{ status: 'success', created_at: new Date().toISOString() }], 0),
        ...over,
    };
}

test('buildEmbed: one compact embed, within Discord limits, green when healthy', () => {
    const e = buildEmbed(sampleReport(), { now: new Date('2026-11-23T08:00:00Z') });
    assert.equal(e.title, 'Weekly health report');
    assert.equal(e.color, 0x2e7d32);
    assert.ok(e.fields.length <= LIMITS.fields);
    for (const f of e.fields) assert.ok(f.value.length <= LIMITS.fieldValue && f.value.length > 0);
    assert.ok(embedSize(e) <= LIMITS.total);
    const names = e.fields.map((f) => f.name).join(' | ');
    for (const want of ['Slow queries', 'Slow pages (7 d): 12 of 9000 answers over 3 s', 'Disk growth', 'Databases', 'Backups', 'AIDE', 'Errors in logs', 'GlitchTip', 'Certificates', 'pm2 restarts', 'Forgejo CI']) assert.ok(names.includes(want), want);
    assert.equal(e.fields.find((f) => f.name.startsWith('Slow pages')).value, 'GET /manage/:guildId/audit-logs: 12× over 3 s of 60, longest 40.4 s\nGET /status: 1× over 1 s of 900, longest 1.2 s');
    const certs = e.fields.find((f) => f.name.startsWith('Certificates')).value;
    assert.match(certs, /2027-02-20/);
    assert.doesNotMatch(e.fields.find((f) => f.name.startsWith('pm2')).value, /idle/);
});

test('what only the owner can repair comes first and turns the report orange; nothing to do is no field', () => {
    const lines = ['Voice training on your PC has not answered since <t:1795252005:f>. Start the PC.', 'Clips in a member\'s own voice cannot be marked since <t:1795252005:f>, an ordinary voice speaks instead.'];
    const e = buildEmbed(sampleReport({ attention: { lines } }));
    assert.deepEqual([e.fields[0].name, e.fields[0].value, e.color], ['Needs attention', lines.join('\n'), 0xef6c00]);
    assert.ok(!buildEmbed(sampleReport({ attention: { lines: [] } })).fields.some((f) => f.name === 'Needs attention'));
    assert.match(buildEmbed(sampleReport({ attention: { error: 'connect ECONNREFUSED' } })).fields[0].value, /^unavailable: connect ECONNREFUSED/);
});

test('buildEmbed turns red on a failed backup or an expiring cert, and survives broken sections', () => {
    const failed = buildEmbed(sampleReport({ backups: { units: [{ label: 'off-site staging (PC pull)', result: 'exit-code', status: 1, ageH: 3, maxAgeH: 30 }] } }));
    assert.equal(failed.color, 0xc62828);
    assert.match(failed.fields.find((f) => f.name === 'Backups').value, /❌/);
    const cert = buildEmbed(sampleReport({ certs: { list: [{ name: 'x', days: 5 }] } }));
    assert.equal(cert.color, 0xc62828);
    const broken = buildEmbed(sampleReport({ slow: { error: 'Loki HTTP 503' }, ci: { error: 'no token' }, glitchtip: { error: 'docker: permission denied' } }));
    assert.match(broken.fields[0].value, /unavailable: Loki HTTP 503/);
    assert.ok(embedSize(broken) <= LIMITS.total);
});

test('backup dumps (mysqldump SQL_NO_CACHE reads) are told apart from app queries', () => {
    assert.equal(isBackupDump('SELECT /*!40001 SQL_NO_CACHE */ `id`, `throne_username` FROM `throne_price_history`;'), true);
    assert.equal(isBackupDump('SELECT id FROM throne_price_history WHERE id = 1'), false);
    assert.equal(isBackupDump(null), false);
    const e = buildEmbed(sampleReport({ slow: { entries: 4, dumps: 43, top: [] } }));
    assert.match(e.fields[0].name, /4 logged \(\+43 backup-dump reads, not listed\)/);
});

test('a timer job with no result since the reboot is not reported as a failure', () => {
    const now = new Date('2026-11-30T08:00:00Z');
    const unit = (over) => ({ backups: { units: [{ label: 'monthly test job', result: null, status: 0, ageH: null, maxAgeH: 24 * 35, ...over }] } });
    // ran on 21 Nov (timer stamp), result lost at the reboot: informational, embed stays green
    const ran = buildEmbed(sampleReport(unit({ lastTriggerH: 219, nextRunMs: Date.parse('2026-12-02T13:00:00Z') })), { now });
    assert.equal(ran.color, 0x2e7d32);
    assert.match(ran.fields.find((f) => f.name === 'Backups').value, /ℹ️ monthly test job: last started 9 d ago \(result not kept across the reboot\), next 2026-12-02 13:00 UTC/);
    // never fired, first run due within maxAgeH: pending, green
    const due = buildEmbed(sampleReport(unit({ lastTriggerH: null, nextRunMs: Date.parse('2026-12-02T13:00:00Z') })), { now });
    assert.equal(due.color, 0x2e7d32);
    assert.match(due.fields.find((f) => f.name === 'Backups').value, /⏳ monthly test job: first run due 2026-12-02 13:00 UTC/);
    // last trigger older than maxAgeH, or never fired and nothing scheduled: still red
    for (const over of [{ lastTriggerH: 24 * 40, nextRunMs: null }, { lastTriggerH: null, nextRunMs: null }]) {
        const bad = buildEmbed(sampleReport(unit(over)), { now });
        assert.equal(bad.color, 0xc62828);
        assert.match(bad.fields.find((f) => f.name === 'Backups').value, /❌ monthly test job: never ran/);
    }
});

test('clampEmbed trims oversized embeds to 6000 characters', () => {
    const big = { title: 't', description: 'd', fields: Array.from({ length: 10 }, (_, i) => ({ name: `f${i}`, value: Array.from({ length: 30 }, () => 'x'.repeat(30)).join('\n') })) };
    assert.ok(embedSize(big) > LIMITS.total);
    const c = clampEmbed(big);
    assert.ok(embedSize(c) <= LIMITS.total, String(embedSize(c)));
    assert.equal(c.fields.length, 10);
});

test('the report script loads without side effects and exposes collect()', async () => {
    const mod = await import('../scripts/weekly-health-report.mjs');
    assert.equal(typeof mod.collect, 'function');
});
