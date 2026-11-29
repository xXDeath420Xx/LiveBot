/*
 * Re-announcement cooldown (core/feeds/reannounce-cooldown.js) and the GoLiveSlow p95 leaving out cooldown-held posts
 * (jobs/go-live-speed-watch.js, core/insights/insights-data.js loadGoLiveSpeed, core/feeds/latency-ledger.js recordGoLive).
 * Incident 2026-11-23: gaminggravel's post was deleted after 6 offline checks at 06:17:08, the stream restarted at
 * 06:17:28 (new started_at) and the cooldown held the new post until 06:29:10; that one post fired GoLiveSlow.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReannounceCooldowns, RE_ANNOUNCE_COOLDOWN_MS, RESTART_BYPASS_WINDOW_MS } from '../core/feeds/reannounce-cooldown.js';
import { recordGoLive, COOLDOWN_NOTE } from '../core/feeds/latency-ledger.js';
import { checkGoLiveSpeed } from '../jobs/go-live-speed-watch.js';
import { loadGoLiveSpeed } from '../core/insights/insights-data.js';

const T = (s) => Date.parse(s);
const SLOT = '985116833193553930-twitch-gaminggravel-1415373602068496545';
const OLD_START = '2026-11-23T04:02:11Z';
const NEW_START = '2026-11-23T06:17:28Z';

test('restart with a new broadcast after the offline delete is posted at once', () => {
    const cd = createReannounceCooldowns();
    cd.start(SLOT, { kind: 'removed', startedAt: OLD_START, now: T('2026-11-23T06:17:08Z') });
    const r = cd.check(SLOT, { startedAt: NEW_START, now: T('2026-11-23T06:17:43Z') });
    assert.deepEqual(r, { allow: true, bypass: true });
    // the cooldown is gone: a retry of a failed send in the next cycle is not held either
    assert.deepEqual(cd.check(SLOT, { startedAt: NEW_START, now: T('2026-11-23T06:18:38Z') }), { allow: true });
    assert.equal(cd.takeHeld(SLOT, NEW_START), false);
});

test('without the old start time, a broadcast that began after the cleanup counts as new', () => {
    const cd = createReannounceCooldowns();
    cd.start(SLOT, { kind: 'removed', startedAt: null, now: T('2026-11-23T06:17:08Z') });
    assert.equal(cd.check(SLOT, { startedAt: '2026-11-23T05:00:00Z', now: T('2026-11-23T06:17:43Z') }).allow, false);
    assert.equal(cd.check(SLOT, { startedAt: NEW_START, now: T('2026-11-23T06:17:50Z') }).bypass, true);
});

test('the same broadcast coming back (API flicker), a kept post and an unknown start stay in the cooldown', () => {
    const now = T('2026-11-23T06:17:08Z');
    const flicker = createReannounceCooldowns();
    flicker.start(SLOT, { kind: 'removed', startedAt: OLD_START, now });
    // the database copy of started_at can differ by under a second from the API's string
    const r = flicker.check(SLOT, { startedAt: '2026-11-23T04:02:11.400Z', now: now + 60_000 });
    assert.equal(r.allow, false);
    assert.equal(r.remainingMs, RE_ANNOUNCE_COOLDOWN_MS - 60_000);

    const kept = createReannounceCooldowns();
    kept.start(SLOT, { kind: 'kept', startedAt: OLD_START, now });
    assert.equal(kept.check(SLOT, { startedAt: NEW_START, now: now + 60_000 }).allow, false);

    const unknown = createReannounceCooldowns();
    unknown.start(SLOT, { kind: 'removed', startedAt: OLD_START, now });
    assert.equal(unknown.check(SLOT, { startedAt: null, now: now + 60_000 }).allow, false);
});

test('a second flap within the window is held until the cooldown ends, and that post is marked', () => {
    const cd = createReannounceCooldowns();
    const t0 = T('2026-11-23T06:17:08Z');
    cd.start(SLOT, { kind: 'removed', startedAt: OLD_START, now: t0 });
    assert.equal(cd.check(SLOT, { startedAt: NEW_START, now: t0 + 35_000 }).bypass, true);   // first restart: posted

    // that post is deleted after 6 offline checks, and the stream restarts again with a third started_at
    const t1 = t0 + 8 * 60_000;
    const third = '2026-11-23T06:25:30Z';
    cd.start(SLOT, { kind: 'removed', startedAt: NEW_START, now: t1 });
    const held = cd.check(SLOT, { startedAt: third, now: t1 + 30_000 });
    assert.equal(held.allow, false);
    assert.ok(t1 + 30_000 - (t0 + 35_000) < RESTART_BYPASS_WINDOW_MS);
    assert.equal(cd.check(SLOT, { startedAt: third, now: t1 + 5 * 60_000 }).allow, false);

    // cooldown over: posted, and the post is reported as cooldown-held (once)
    assert.deepEqual(cd.check(SLOT, { startedAt: third, now: t1 + RE_ANNOUNCE_COOLDOWN_MS }), { allow: true });
    assert.equal(cd.takeHeld(SLOT, third), true);
    assert.equal(cd.takeHeld(SLOT, third), false);
});

test('after the bypass window a restart is posted at once again', () => {
    const cd = createReannounceCooldowns();
    const t0 = T('2026-11-23T06:17:08Z');
    cd.start(SLOT, { kind: 'removed', startedAt: OLD_START, now: t0 });
    assert.equal(cd.check(SLOT, { startedAt: NEW_START, now: t0 + 30_000 }).bypass, true);
    const t1 = t0 + RESTART_BYPASS_WINDOW_MS + 60_000;
    cd.start(SLOT, { kind: 'removed', startedAt: NEW_START, now: t1 });
    assert.equal(cd.check(SLOT, { startedAt: '2026-11-23T06:49:00Z', now: t1 + 20_000 }).bypass, true);
});

test('recordGoLive stores note cooldown and logs delay=cooldown', async () => {
    const calls = [];
    const db = { async execute(sql, a) { calls.push([sql, a]); return [{ affectedRows: 1 }]; } };
    await recordGoLive({
        platform: 'twitch', streamerId: 6501, startedAt: NEW_START, channelId: '1415373602068496545', guildId: '985116833193553930',
        messageId: null, detectedAt: T('2026-11-23T06:17:43Z'), path: 'push', note: COOLDOWN_NOTE,
    }, { db });
    const ins = calls.find(([sql]) => sql.includes('INSERT IGNORE INTO feed_latency_ledger'));
    assert.match(ins[0], /claimed_ms, note\)/);
    assert.equal(ins[1].at(-1), 'cooldown');
    assert.equal(ins[1][1], '6501:1795414648');
    // without a note the column gets NULL
    calls.length = 0;
    await recordGoLive({ platform: 'twitch', streamerId: 6501, startedAt: NEW_START, channelId: '1', guildId: '2', path: 'push' }, { db });
    assert.equal(calls.find(([sql]) => sql.includes('INSERT IGNORE'))[1].at(-1), null);
});

/** A feed_latency_ledger stand-in for the speed queries: applies the note filter the way MariaDB would. */
function speedDb(rows) {
    return {
        seen: [],
        async query(sql, params) {
            this.seen.push([sql, params]);
            if (sql.includes('COUNT(*)')) return [[{ n: 0 }]];
            // the speed query leaves out every note in jobs/go-live-speed-watch.js EXCLUDED_NOTES: note NOT IN (?, ...)
            const m = sql.match(/note IS NULL OR note NOT IN \(([?, ]+)\)/);
            const drop = m ? params.slice(-(m[1].match(/\?/g) || []).length) : [];
            return [rows.filter(r => r.note == null || !drop.includes(r.note))];
        },
    };
}

test('the GoLiveSlow alarm leaves cooldown-held posts out of the p95', async () => {
    const now = T('2026-11-23T06:30:00Z');
    const fast = [18, 19, 20, 21, 23].map(s => ({ platform: 'twitch', total_ms: s * 1000, sent_ms: now - 60_000, note: null }));
    const heldRow = { platform: 'twitch', total_ms: 703_000, sent_ms: now - 50_000, note: 'cooldown' };
    const lines = [];
    const log = { warn: (msg) => lines.push(msg) };
    const db = speedDb([...fast, heldRow]);
    const res = await checkGoLiveSpeed(db, { now, log });
    assert.ok(db.seen[0][1].includes('cooldown'));
    assert.equal(res.find(r => r.platform === 'twitch').n, 5);
    assert.equal(res.find(r => r.platform === 'twitch').over, false);
    assert.equal(lines.length, 0);

    // a real slow post (no note) still fires it
    const slow = speedDb([...fast.slice(0, 2), { platform: 'twitch', total_ms: 300_000, sent_ms: now - 10_000, note: null }]);
    await checkGoLiveSpeed(slow, { now, log });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[GoLiveSpeed\] p95 over threshold: twitch 5m 0s/);
});

test('the owner console speed figures leave cooldown-held posts out and count them apart', async () => {
    const now = T('2026-11-23T06:30:00Z');
    const rows = [18, 19, 20].map(s => ({ platform: 'twitch', total_ms: s * 1000, sent_ms: now - 60_000, note: null }));
    rows.push({ platform: 'twitch', total_ms: 703_000, sent_ms: now - 50_000, note: 'cooldown' });
    const s = await loadGoLiveSpeed(speedDb(rows), { now });
    const m30 = s.windows.m30.find(r => r.platform === 'twitch');
    assert.equal(m30.n, 3);
    assert.equal(m30.p95, 20_000);
    assert.equal(s.cooldownHeld, 1);
});
