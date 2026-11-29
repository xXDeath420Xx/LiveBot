import test from 'node:test';
import assert from 'node:assert/strict';
import { STALE_RUN_HOURS, abandonStaleRunsQuery, daysToCheck, pickCandidates } from '../core/autofix/candidates.js';

const NOW = new Date('2026-11-27T09:20:00Z');
const ago = (days) => new Date(NOW.getTime() - days * 86_400_000);
const row = (o) => ({ day: '2026-11-26', level: 'error', signature: 'sig a', count: 10, prev: 0, sample: 's', ...o });

test('daysToCheck: first run looks at yesterday only', () => {
    assert.deepEqual(daysToCheck(null, '2026-11-27'), ['2026-11-26']);
});

test('daysToCheck catch-up: covers missed days, never more than 3', () => {
    assert.deepEqual(daysToCheck('2026-11-24', '2026-11-27'), ['2026-11-25', '2026-11-26']);
    assert.deepEqual(daysToCheck('2026-11-01', '2026-11-27'), ['2026-11-24', '2026-11-25', '2026-11-26']);
});

test('daysToCheck: nothing new when yesterday was already done; crosses month and year ends', () => {
    assert.deepEqual(daysToCheck('2026-11-26', '2026-11-27'), []);
    assert.deepEqual(daysToCheck('2026-12-30', '2027-01-01'), ['2026-12-31']);
    assert.deepEqual(daysToCheck(null, '2027-01-01'), ['2026-12-31']);
});

test('pickCandidates: quiet period after skipped is 14 days (day 13 hidden, day 15 offered)', () => {
    for (const status of ['skipped', 'no_fix', 'needs_owner', 'expired', 'failed']) {
        const f = [row({})];
        assert.equal(pickCandidates({ flagged: f, history: [{ signature: 'sig a', status, created_at: ago(13) }], now: NOW }).length, 0, status + ' d13');
        assert.equal(pickCandidates({ flagged: f, history: [{ signature: 'sig a', status, created_at: ago(15) }], now: NOW }).length, 1, status + ' d15');
    }
});

test('pickCandidates: quiet period after shipped is 30 days (day 29 hidden, day 31 offered)', () => {
    const f = [row({})];
    assert.equal(pickCandidates({ flagged: f, history: [{ signature: 'sig a', status: 'shipped', created_at: ago(29) }], now: NOW }).length, 0);
    assert.equal(pickCandidates({ flagged: f, history: [{ signature: 'sig a', status: 'shipped', created_at: ago(31) }], now: NOW }).length, 1);
});

test('pickCandidates: open statuses block at any age', () => {
    for (const status of ['proposed', 'approved', 'shipping']) {
        assert.equal(pickCandidates({ flagged: [row({})], history: [{ signature: 'sig a', status, created_at: ago(200) }], now: NOW }).length, 0, status);
    }
});

test('pickCandidates: history for another signature does not block; created_at may be a string', () => {
    const out = pickCandidates({ flagged: [row({})], history: [{ signature: 'other', status: 'proposed', created_at: ago(1) }], now: NOW });
    assert.equal(out.length, 1);
    const blocked = pickCandidates({ flagged: [row({})], history: [{ signature: 'sig a', status: 'skipped', created_at: ago(1).toISOString() }], now: NOW });
    assert.equal(blocked.length, 0);
});

test('pickCandidates: signatures are matched exactly (case preserved)', () => {
    const hist = [{ signature: 'Sig A', status: 'proposed', created_at: ago(1) }];
    assert.equal(pickCandidates({ flagged: [row({ signature: 'sig a' })], history: hist, now: NOW }).length, 1);
});

test('pickCandidates: same signature on several days keeps the latest day', () => {
    const out = pickCandidates({
        flagged: [row({ day: '2026-11-25', count: 99 }), row({ day: '2026-11-26', count: 7 }), row({ day: '2026-11-24', count: 50 })],
        history: [], now: NOW,
    });
    assert.equal(out.length, 1);
    assert.equal(out[0].day, '2026-11-26');
    assert.equal(out[0].count, 7);
});

test('pickCandidates: errors before warns, then count descending, cut to max', () => {
    const flagged = [
        row({ signature: 'w big', level: 'warn', count: 5000 }),
        row({ signature: 'e small', level: 'error', count: 6 }),
        row({ signature: 'e big', level: 'error', count: '300' }),
        row({ signature: 'w small', level: 'warn', count: 9 }),
    ];
    const out = pickCandidates({ flagged, history: [], now: NOW });
    assert.deepEqual(out.map((c) => c.signature), ['e big', 'e small', 'w big', 'w small']);
    assert.equal(out[0].count, 300);
    assert.deepEqual(pickCandidates({ flagged, history: [], now: NOW, max: 2 }).map((c) => c.signature), ['e big', 'e small']);
});

test('pickCandidates: default max is 5 and output has only the documented fields', () => {
    const flagged = Array.from({ length: 8 }, (_, i) => row({ signature: 's' + i, count: 10 + i, extra: 'x' }));
    const out = pickCandidates({ flagged, history: [], now: NOW });
    assert.equal(out.length, 5);
    assert.deepEqual(Object.keys(out[0]).sort(), ['count', 'day', 'level', 'prev', 'sample', 'signature']);
});

test('pickCandidates: empty input gives empty list', () => {
    assert.deepEqual(pickCandidates({ flagged: [], history: [], now: NOW }), []);
});

test('abandonStaleRunsQuery: only running runs older than 3 hours become failed/abandoned', () => {
    assert.equal(STALE_RUN_HOURS, 3);
    const [sql, params] = abandonStaleRunsQuery();
    assert.equal(sql, "UPDATE autofix_runs SET status = 'failed', finished_at = NOW(), note = 'abandoned' WHERE status = 'running' AND started_at < NOW() - INTERVAL ? HOUR");
    assert.deepEqual(params, [3]);
    assert.deepEqual(abandonStaleRunsQuery(5)[1], [5]);
    for (const bad of [0, -1, 1.5, '3', null]) assert.throws(() => abandonStaleRunsQuery(bad), /bad stale-run age/);
});
