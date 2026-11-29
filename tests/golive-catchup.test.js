/*
 * Go-live catch-up posts and the alert echo (2026-11-29).
 * Incident: at ~02:50 UTC seven Twitch streamers who had been live for hours were newly subscribed in one server. Their
 * first go-live posts were recorded in feed_latency_ledger with total_ms = stream start -> our post = hours, and
 * jobs/go-live-speed-watch.js logged "[GoLiveSpeed] p95 over threshold: twitch 332m 17s (limit 2m 0s, 12 posts in
 * 30 min)". That fired GoLiveSlow, plus NewErrorType (jobs/new-error-alert.js re-logged the line as new after a deploy),
 * and GoLiveSlow matched that [NewError] copy as well, with an empty platform ("Go-live posts are slow on ").
 *
 * Covers: catch-up classification (core/feeds/latency-ledger.js catchUpReason / goLiveCatchUp), the speed query and the
 * owner console leaving catch-ups out, the NewError skip list, and the Loki rules ignoring [NewError] copies.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import {
    catchUpReason, goLiveCatchUp, subscriptionCreatedMs, recordGoLive, CATCHUP_NOTE, COOLDOWN_NOTE, PROCESS_START_MS,
    RESTART_GRACE_MS,
} from '../core/feeds/latency-ledger.js';
import { checkGoLiveSpeed, EXCLUDED_NOTES } from '../jobs/go-live-speed-watch.js';
import { loadGoLiveSpeed } from '../core/insights/insights-data.js';
import { BACKLOG_MS } from '../core/insights/insights-logic.js';
import { createDetector, hasDedicatedAlert, DEDICATED_ALERT_PREFIXES, TAG } from '../jobs/new-error-alert.js';
import { signatureOf } from '../jobs/health-digest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T = (s) => Date.parse(s);
const H = 3600_000;

// ---------------------------------------------------------------- classification

test('catch-up: a subscription made after the stream started is a catch-up, whatever the process start', () => {
    const processStartMs = T('2026-11-25T00:00:00Z');   // long-running process
    const startedAt = '2026-11-28T21:18:00Z';            // live for 5.5 h ...
    const created = T('2026-11-29T02:50:12Z');           // ... when the server added the streamer
    assert.equal(catchUpReason({ startedAt, subscriptionCreatedAt: created, processStartMs }), 'subscription');
    assert.equal(catchUpReason({ startedAt, subscriptionCreatedAt: new Date(created), processStartMs }), 'subscription');
});

test('catch-up: a stream that started well before this process did is a restart catch-up', () => {
    const processStartMs = T('2026-11-29T03:00:00Z');
    assert.equal(RESTART_GRACE_MS, 5 * 60_000);
    assert.equal(catchUpReason({ startedAt: '2026-11-29T02:54:30Z', subscriptionCreatedAt: null, processStartMs }), 'restart');
    assert.equal(catchUpReason({ startedAt: '2026-11-28T22:00:00Z', subscriptionCreatedAt: null, processStartMs }), 'restart');
    // an old subscription does not change that
    assert.equal(catchUpReason({ startedAt: '2026-11-29T02:54:30Z', subscriptionCreatedAt: T('2026-01-01T00:00:00Z'), processStartMs }), 'restart');
});

test('catch-up: a stream that started within the grace before a restart (or a crash loop) is still timed', () => {
    const processStartMs = T('2026-11-29T03:00:00Z');
    // 30 s and 4 min 59 s before the restart: a slow post here is real lag around the restart, not hidden
    assert.equal(catchUpReason({ startedAt: '2026-11-29T02:59:30Z', subscriptionCreatedAt: null, processStartMs }), null);
    assert.equal(catchUpReason({ startedAt: processStartMs - RESTART_GRACE_MS + 1000, subscriptionCreatedAt: null, processStartMs }), null);
    // exactly at the grace edge: not yet a catch-up; one ms past it: a catch-up
    assert.equal(catchUpReason({ startedAt: processStartMs - RESTART_GRACE_MS, subscriptionCreatedAt: null, processStartMs }), null);
    assert.equal(catchUpReason({ startedAt: processStartMs - RESTART_GRACE_MS - 1, subscriptionCreatedAt: null, processStartMs }), 'restart');
    // a crash loop restarting every minute: each start is within the grace of a stream that began 2 min ago
    for (const restartAt of [T('2026-11-29T03:01:00Z'), T('2026-11-29T03:02:00Z'), T('2026-11-29T03:03:00Z')]) {
        assert.equal(catchUpReason({ startedAt: '2026-11-29T03:00:00Z', processStartMs: restartAt }), null);
    }
    // the grace is a parameter, and a subscription made after the start is a catch-up whatever the grace
    assert.equal(catchUpReason({ startedAt: '2026-11-29T02:59:30Z', processStartMs, restartGraceMs: 0 }), 'restart');
    assert.equal(catchUpReason({ startedAt: '2026-11-29T02:59:30Z', subscriptionCreatedAt: T('2026-11-29T02:59:40Z'), processStartMs }), 'subscription');
});

test('catch-up: a real go-live (subscription older than the stream, stream after process start) is not one', () => {
    const processStartMs = T('2026-11-25T00:00:00Z');
    assert.equal(catchUpReason({ startedAt: '2026-11-29T02:50:00Z', subscriptionCreatedAt: T('2026-10-01T00:00:00Z'), processStartMs }), null);
    // unknown creation time (rows older than migration 520) falls back to the restart check only
    assert.equal(catchUpReason({ startedAt: '2026-11-29T02:50:00Z', subscriptionCreatedAt: null, processStartMs }), null);
    // same second as the stream start: not after it
    assert.equal(catchUpReason({ startedAt: '2026-11-29T02:50:00Z', subscriptionCreatedAt: T('2026-11-29T02:50:00Z'), processStartMs }), null);
    // no start time: nothing to compare
    assert.equal(catchUpReason({ startedAt: null, subscriptionCreatedAt: T('2026-11-29T02:50:00Z'), processStartMs }), null);
    assert.equal(typeof PROCESS_START_MS, 'number');
});

test('goLiveCatchUp reads subscriptions.created_at once and fails open', async () => {
    const seen = [];
    const db = (rows) => ({ async execute(sql, a) { seen.push([sql, a]); return [rows]; } });
    const processStartMs = T('2026-11-25T00:00:00Z');
    // mysql2 returns UNIX_TIMESTAMP(...) * 1000 as a DECIMAL string
    const r = await goLiveCatchUp({ startedAt: '2026-11-28T21:18:00Z', subscriptionId: 4242 },
        { db: db([{ created_ms: String(T('2026-11-29T02:50:12Z')) + '.000' }]), processStartMs });
    assert.equal(r, 'subscription');
    assert.match(seen[0][0], /UNIX_TIMESTAMP\(created_at\) \* 1000 AS created_ms FROM subscriptions WHERE subscription_id = \?/);
    assert.deepEqual(seen[0][1], ['4242']);

    // created_at NULL (row from before the migration), no row, column missing, database down: not a catch-up by subscription
    assert.equal(await subscriptionCreatedMs(1, { db: db([{ created_ms: null }]) }), null);
    assert.equal(await subscriptionCreatedMs(1, { db: db([]) }), null);
    const missing = { async execute() { const e = new Error("Unknown column 'created_at'"); e.code = 'ER_BAD_FIELD_ERROR'; throw e; } };
    assert.equal(await subscriptionCreatedMs(1, { db: missing }), null);
    assert.equal(await goLiveCatchUp({ startedAt: '2026-11-29T02:50:00Z', subscriptionId: 1 }, { db: missing, processStartMs }), null);
    assert.equal(await goLiveCatchUp({ startedAt: '2026-11-29T02:50:00Z', subscriptionId: 1 }, { db: missing, processStartMs: T('2026-11-29T03:00:00Z') }), 'restart');
    assert.equal(await goLiveCatchUp({ startedAt: '2026-11-29T02:58:00Z', subscriptionId: 1 }, { db: missing, processStartMs: T('2026-11-29T03:00:00Z') }), null);
    // no subscription id or start time: no read at all
    seen.length = 0;
    assert.equal(await subscriptionCreatedMs(null, { db: db([]) }), null);
    assert.equal(await goLiveCatchUp({ startedAt: null, subscriptionId: 1 }, { db: db([]) }), null);
    assert.equal(seen.length, 0);
});

test('recordGoLive stores note catchup', async () => {
    const calls = [];
    const db = { async execute(sql, a) { calls.push([sql, a]); return [{ affectedRows: 1 }]; } };
    const lat = await recordGoLive({
        platform: 'twitch', streamerId: 7001, startedAt: '2026-11-28T21:18:00Z', channelId: '1', guildId: '2',
        messageId: null, detectedAt: T('2026-11-29T02:50:20Z'), path: 'poll', note: CATCHUP_NOTE, catchUp: 'subscription',
    }, { db });
    const ins = calls.find(([sql]) => sql.includes('INSERT IGNORE INTO feed_latency_ledger'));
    assert.equal(ins[1].at(-1), 'catchup');
    assert.ok(lat.total_ms > 5 * H, 'the row still keeps the real (hours-long) time');
});

test('stream-manager classifies a NEW go-live post before recording it (cooldown first, then catch-up)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'core/stream-manager.js'), 'utf8');
    assert.match(src, /goLiveCatchUp\(\{ startedAt: goLiveStart, subscriptionId: subscription\.subscription_id \}\)/);
    assert.match(src, /note: cooldownHeld \? COOLDOWN_NOTE : catchUp \? CATCHUP_NOTE : null/);
    // a broadcast the category / title filter held back is a catch-up once it matches ('filter')
    assert.match(src, /filterHeldStarts\.set\(announcementKey, \{ startedAt: heldStart, since: Date\.now\(\) \}\)/);
    assert.match(src, /Date\.now\(\) - filterHold\.since >= FILTER_HOLD_MIN_MS/);
    assert.match(src, /filterDelayed \? Promise\.resolve\('filter'\)/);
});

// ---------------------------------------------------------------- the speed query and the owner console

/** A feed_latency_ledger stand-in for the speed queries: applies the note filter the way MariaDB would. */
function speedDb(rows) {
    return {
        seen: [],
        async query(sql, params) {
            this.seen.push([sql, params]);
            if (sql.includes('COUNT(*)')) return [[{ n: 0 }]];
            const m = sql.match(/note IS NULL OR note NOT IN \(([?, ]+)\)/);
            const drop = m ? params.slice(-(m[1].match(/\?/g) || []).length) : [];
            return [rows.filter(r => r.note == null || !drop.includes(r.note))];
        },
    };
}

test('the GoLiveSlow check leaves catch-up posts out (incident replay: 7 streamers live for hours)', async () => {
    const now = T('2026-11-29T02:55:00Z');
    // hours-long but under BACKLOG_MS (6 h), so the backlog cut alone did not drop them
    const catchUps = [19_937_000, 18_000_000, 17_500_000, 16_000_000, 15_000_000, 12_000_000, 9_000_000]
        .map(ms => ({ platform: 'twitch', total_ms: ms, sent_ms: now - 4 * 60_000, note: 'catchup' }));
    assert.ok(catchUps.every(r => r.total_ms <= BACKLOG_MS));
    const fast = [14, 18, 21, 25, 31].map(s => ({ platform: 'twitch', total_ms: s * 1000, sent_ms: now - 60_000, note: null }));
    const lines = [];
    const log = { warn: (msg, ctx) => lines.push([msg, ctx]) };
    const db = speedDb([...catchUps, ...fast]);
    const res = await checkGoLiveSpeed(db, { now, log });
    assert.deepEqual(EXCLUDED_NOTES, [COOLDOWN_NOTE, CATCHUP_NOTE]);
    assert.deepEqual(db.seen[0][1].slice(-2), ['cooldown', 'catchup']);
    assert.match(db.seen[0][0], /note IS NULL OR note NOT IN \(\?, \?\)/);
    const tw = res.find(r => r.platform === 'twitch');
    assert.equal(tw.n, 5);
    assert.equal(tw.over, false);
    assert.equal(lines.length, 0);

    // without the exclusion this is exactly the alarm that fired
    const unfiltered = { async query() { return [[...catchUps, ...fast]]; } };
    await checkGoLiveSpeed(unfiltered, { now, log });
    assert.equal(lines.length, 1);
    assert.match(lines[0][0], /^\[GoLiveSpeed\] p95 over threshold: twitch 332m 17s \(limit 2m 0s, 12 posts in 30 min\)$/);
    assert.equal(lines[0][1].platform, 'twitch');
    assert.equal(lines[0][1].category, 'streams');
});

test('the owner console speed figures leave catch-ups out and count them apart from cooldown-held posts', async () => {
    const now = T('2026-11-29T02:55:00Z');
    const rows = [18, 19, 20].map(s => ({ platform: 'twitch', total_ms: s * 1000, sent_ms: now - 60_000, note: null }));
    rows.push({ platform: 'twitch', total_ms: 19_937_000, sent_ms: now - 50_000, note: 'catchup' });
    rows.push({ platform: 'twitch', total_ms: 18_000_000, sent_ms: now - 50_000, note: 'catchup' });
    rows.push({ platform: 'twitch', total_ms: 703_000, sent_ms: now - 50_000, note: 'cooldown' });
    const s = await loadGoLiveSpeed(speedDb(rows), { now });
    const m30 = s.windows.m30.find(r => r.platform === 'twitch');
    assert.equal(m30.n, 3);
    assert.equal(m30.p95, 20_000);
    assert.equal(s.catchUp, 2);
    assert.equal(s.cooldownHeld, 1);
    const view = fs.readFileSync(path.join(ROOT, 'dashboard/views/super-admin-platform-metrics.ejs'), 'utf8');
    assert.match(view, /s\.catchUp/);
});

test('the Grafana go-live p95 panels leave catch-ups out too', () => {
    const gen = fs.readFileSync(path.join(ROOT, 'ops/logging/dashboards/generate.mjs'), 'utf8');
    assert.match(gen, /delay!~"cooldown\|catchup"/);
    assert.match(gen, /delay="catchup"/);
});

// ---------------------------------------------------------------- NewError skip list

const GOLIVE_LINE = '[GoLiveSpeed] p95 over threshold: twitch 332m 17s (limit 2m 0s, 12 posts in 30 min)';

test('NewError does not re-log lines that have their own alert rule, but still reports other new ones', () => {
    const now = 10 * H;
    const det = createDetector({ known: new Set(), now: () => now, deploy: () => ({ at: now - 30 * 60_000, tag: 'prod-20261129-022000' }) });
    assert.equal(det.check('warn', GOLIVE_LINE), null);
    assert.equal(det.check('warn', '[GoLiveSpeed] p95 over threshold: kick 9m 1s (limit 3m 0s, 4 posts in 30 min)'), null);
    assert.equal(det.check('error', '[FeedHealth] Source down: X @someone'), null);
    assert.equal(det.check('error', '\x1b[31m[RestoreDrill] FAILED: row counts off\x1b[0m'), null);
    // the same modules' other lines have no dedicated rule: still new
    const failed = det.check('warn', '[GoLiveSpeed] check failed: Too many connections');
    assert.equal(failed?.[0]?.kind, 'new');
    // away from a deploy: the dedicated line stays quiet even at error level, a genuinely new error still alerts
    const later = createDetector({ known: new Set(), now: () => 10 * H, deploy: () => null });
    assert.equal(later.check('error', GOLIVE_LINE), null);
    assert.equal(later.check('error', '[Stream Manager] Something broke 12345')?.[0]?.reason, 'brand new error');
    assert.equal(hasDedicatedAlert('  [GeminiBudget] cap reached: paid ...'), true);
    assert.equal(hasDedicatedAlert('[FeedHealth] Self-heal failed: X'), false);
});

// ---------------------------------------------------------------- Loki rules vs the [NewError] copy

const RULES = fs.readFileSync(path.join(ROOT, 'ops/logging/rules/fake/log-alerts.yaml'), 'utf8');
const blocks = () => RULES.split('\n      - alert: ').slice(1).map(b => ({ name: b.split('\n')[0].trim(), text: b }));
const exprOf = (b) => b.text.slice(b.text.indexOf('expr:')).split('\n        for:')[0];

/** The line filters of every stream selector in a LogQL expression (up to the first parser stage), applied to a line. */
function lineFiltersPass(expr, line) {
    let ok = false, any = false;
    for (const m of expr.matchAll(/\{[^}]*\}/g)) {
        const rest = expr.slice(m.index + m[0].length);
        const stop = rest.search(/\|\s*(regexp|json|logfmt|line_format|unwrap|label_format)\b|\[\d|\[\$/);
        const filters = stop >= 0 ? rest.slice(0, stop) : rest;
        const toks = [...filters.matchAll(/(\|=|!=|\|~|!~)\s*("(?:[^"\\]|\\.)*"|`[^`]*`)/g)];
        if (!toks.length) continue;
        any = true;
        let pass = true;
        for (const [, op, raw] of toks) {
            const val = raw.startsWith('`') ? raw.slice(1, -1) : JSON.parse(raw);
            const hit = op === '|=' || op === '!=' ? line.includes(val) : new RegExp(val).test(line);
            if ((op === '|=' || op === '|~') !== hit) { pass = false; break; }
        }
        ok = ok || pass;
    }
    return any && ok;
}

/** What jobs/new-error-alert.js emit() writes for a message (logger file format). */
const echo = (msg) => `[2026-11-29 02:55:01] [WARN] ${TAG} ${signatureOf(msg)} ${msg} | Context: {"category":"health","new_error_level":"warn","reason":"first seen 35 min after deploy prod-20261129-022000","deploy":"prod-20261129-022000"}`;

test('GoLiveSlow counts the job line (platform "twitch") and not its [NewError] copy', () => {
    const b = blocks().find(x => x.name === 'GoLiveSlow');
    const expr = exprOf(b);
    const original = `[2026-11-29 02:55:00] [WARN] ${GOLIVE_LINE} | Context: {"category":"streams","platform":"twitch","p95_ms":19937000,"p50_ms":1000,"threshold_ms":120000,"n":12}`;
    assert.equal(lineFiltersPass(expr, original), true);
    assert.equal(lineFiltersPass(expr, echo(GOLIVE_LINE)), false);
    const re = new RegExp(expr.match(/regexp `([^`]+)`/)[1].replace('(?P<', '(?<'));
    assert.equal(original.match(re).groups.platform, 'twitch');
    assert.equal(echo(GOLIVE_LINE).match(re), null, 'the copy has no platform field: it gave platform=""');
    assert.match(expr, /\| platform != "" \[10m\]/);
});

test('FeedSourceDown counts the source line and not its [NewError] copy', () => {
    const expr = exprOf(blocks().find(x => x.name === 'FeedSourceDown'));
    const msg = '[FeedHealth] Source down: X @someone';
    const original = `[2026-11-29 02:55:00] [ERROR] ${msg} | Context: {"source":"twitter:someone","platform":"twitter","fails":3}`;
    assert.equal(lineFiltersPass(expr, original), true);
    assert.equal(lineFiltersPass(expr, echo(msg)), false);
    assert.match(expr, /\| source != "" \[10m\]/);
});

/**
 * The REAL lines: runs jobs/go-live-speed-watch.js checkGoLiveSpeed and core/feeds/feed-health.js (reportFail + tick ->
 * logDown) with the real utils/logger.js in a child process configured as in production (NODE_ENV=production: the
 * console transport writes fileFormat, "... | Context: {...}", which pm2 ships to Loki), and returns its stdout lines.
 * If either log call changes its text or drops the field a rule extracts, the label tests below fail instead of the
 * alert going quiet (the rules drop lines with an empty label, and the NewError skip list keeps them out of NewErrorType).
 */
function realAlertLines() {
    const url = (rel) => pathToFileURL(path.join(ROOT, rel)).href;
    const script = `
        import { checkGoLiveSpeed } from ${JSON.stringify(url('jobs/go-live-speed-watch.js'))};
        import { reportFail, tick } from ${JSON.stringify(url('core/feeds/feed-health.js'))};
        const now = Date.parse('2026-11-29T02:55:00Z');
        const rows = [19937000, 18000000, 17500000, 16000000, 15000000, 12000000, 9000000, 14000, 18000, 21000, 25000, 31000]
            .map((total_ms) => ({ platform: 'twitch', total_ms }));
        await checkGoLiveSpeed({ async query() { return [rows]; } }, { now });
        const t0 = now - 60 * 60_000;
        for (let i = 0; i < 3; i++) reportFail('twitter:someone', new Error('HTTP 503'), { platform: 'twitter', label: 'X @someone' }, t0 + i * 60_000);
        const fakeDb = { async query() { return [[]]; }, async execute() { return [[]]; } };
        await tick(fakeDb, now);
        setTimeout(() => process.exit(0), 50);
    `;
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-golive-log-'));
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: ROOT, encoding: 'utf8', timeout: 30_000,
        env: { ...process.env, NODE_ENV: 'production', LOG_JSON: 'false', LOG_ROTATION: 'false', LOG_LEVEL: 'info', LOG_DIR: logDir,
            DB_HOST: '127.0.0.1', DB_PORT: '9' },
    });
    fs.rmSync(logDir, { recursive: true, force: true });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.split('\n');
}

test('real log lines: GoLiveSlow and FeedSourceDown capture a non-empty label from what the code actually logs', () => {
    const lines = realAlertLines();
    const golive = lines.filter(l => l.includes('[GoLiveSpeed] p95 over threshold'));
    const down = lines.filter(l => l.includes('[FeedHealth] Source down'));
    assert.equal(golive.length, 1, lines.join('\n'));
    assert.equal(down.length, 1, lines.join('\n'));
    assert.match(golive[0], /\[WARN\] \[GoLiveSpeed\] p95 over threshold: twitch 332m 17s .* \| Context: \{/);
    assert.match(down[0], /\[ERROR\] \[FeedHealth\] Source down: X @someone \| Context: \{/);

    const rule = (name) => exprOf(blocks().find(x => x.name === name));
    const labelOf = (expr, line, label) => {
        const re = new RegExp(expr.match(/regexp `([^`]+)`/)[1].replace('(?P<', '(?<'));
        return line.match(re)?.groups?.[label] ?? '';
    };
    assert.equal(lineFiltersPass(rule('GoLiveSlow'), golive[0]), true);
    assert.equal(labelOf(rule('GoLiveSlow'), golive[0], 'platform'), 'twitch');
    assert.equal(lineFiltersPass(rule('FeedSourceDown'), down[0]), true);
    assert.equal(labelOf(rule('FeedSourceDown'), down[0], 'source'), 'twitter:someone');
    // both lines are on NewError's skip list, so these rules are their only alert: the label must be there
    assert.equal(hasDedicatedAlert(golive[0].slice(golive[0].indexOf('[GoLiveSpeed]'))), true);
    assert.equal(hasDedicatedAlert(down[0].slice(down[0].indexOf('[FeedHealth]'))), true);
});

test('every rule that matches a bot line by its tag ignores [NewError] copies', () => {
    const tagRules = blocks().filter(b => {
        const e = exprOf(b);
        return b.name !== 'NewErrorType' && /job=~?"[^"]*pm2/.test(e) && /(\|=|\|~)\s*["`]\\?\[[A-Za-z]/.test(e);
    });
    const names = tagRules.map(b => b.name);
    for (const want of ['FeedSourceDown', 'MessageStoreLarge', 'RestoreDrillFailed', 'GoLiveSlow', 'DependencyAuditHigh', 'InteractionsSlow', 'GeminiPaidCapReached']) {
        assert.ok(names.includes(want), `${want} found as a tag rule`);
    }
    for (const b of tagRules) assert.match(exprOf(b), /!= "\[NewError\]"/, b.name);
    // and NewErrorType itself still matches its own lines
    assert.equal(lineFiltersPass(exprOf(blocks().find(x => x.name === 'NewErrorType')), echo('[Stream Manager] Something broke')), true);
});

test('each NewError skip prefix has a rule of its own in log-alerts.yaml that matches it', () => {
    const exprs = blocks().filter(b => b.name !== 'NewErrorType').map(exprOf);
    for (const p of DEDICATED_ALERT_PREFIXES) {
        const line = `[2026-11-29 02:55:00] [ERROR] ${p}: detail | Context: {"category":"x"}`;
        assert.ok(exprs.some(e => lineFiltersPass(e, line)), `no rule matches "${p}"`);
    }
});
