// Feed self-healing (core/feeds/feed-health.js healers, core/feeds/self-heal.js recoveries).
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import logger from '../utils/logger.js';
import * as fh from '../core/feeds/feed-health.js';
import { buildHealers, registerFeedHealers, unregisterFeedHealers } from '../core/feeds/self-heal.js';

const fakeDb = { execute: async () => [[]] };
const MIN = 60_000;
let lines = [];
const orig = { warn: logger.warn, error: logger.error };
beforeEach(() => {
    fh._reset();
    fh._setHealOptions({ attempts: 3, delaysMs: [1, 1], timeoutMs: 2000 });
    lines = [];
    logger.warn = (m, meta) => lines.push(['warn', m, meta]);
    logger.error = (m, meta) => lines.push(['error', m, meta]);
});
process.on('exit', () => Object.assign(logger, orig));
// feed-health's retry and timeout timers are unref'd (they must never hold the bot open); keep the loop alive here
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));

/** Make a source fail long enough to be down at `now`. */
function failFor(key, platform, now, n = 3) {
    const start = now - 61 * MIN;
    for (let i = 0; i < n; i++) fh.reportFail(key, 'boom', { platform, label: `L ${key}` }, start + i * 1000);
}
// Wait until every heal started by tick() has answered (tick() does not await it), instead of a fixed 30 ms that a CI
// runner at load 30-40 did not always give the heal (2026-11-22 flake). At least one macrotask, at most 5 s.
const settle = async (maxMs = 5000) => {
    const t0 = Date.now();
    do { await new Promise(r => setTimeout(r, 5)); } while (fh.snapshot().some(x => x.healing) && Date.now() - t0 < maxMs);
};
/** Poll `cond` every 10 ms until it is true (at most maxMs). */
const until = async (cond, maxMs = 5000) => {
    const t0 = Date.now();
    while (!cond() && Date.now() - t0 < maxMs) await new Promise(r => setTimeout(r, 10));
};

test('no healer: the down alert fires as before', async () => {
    const now = Date.now();
    failFor('twitter:someone', 'twitter', now);
    await fh.tick(fakeDb, now);
    assert.deepEqual(lines.map(l => l[1]), ['[FeedHealth] Source down: L twitter:someone']);
});

test('heal ok: no alert, "Self-heal ok", and a grace window before it can go down again', async () => {
    const now = Date.now();
    let calls = 0;
    fh.registerHealer('bluesky:jetstream', async () => { calls++; return true; });
    failFor('bluesky:jetstream', 'bluesky', now);
    await fh.tick(fakeDb, now);
    await settle();
    assert.equal(calls, 1);
    assert.deepEqual(lines.map(l => l[1]), ['[FeedHealth] Self-heal ok: L bluesky:jetstream']);
    assert.equal(lines[0][2].attempts, 1);
    const s = fh.snapshot().find(x => x.key === 'bluesky:jetstream');
    assert.equal(s.down, false);
    // still failing inside the grace window: nothing
    fh.reportFail('bluesky:jetstream', 'boom', {}, Date.now());
    await fh.tick(fakeDb, Date.now() + 60_000);
    await settle();
    assert.equal(lines.length, 1);
    // still failing after the grace window: the alert, without a second heal
    await fh.tick(fakeDb, Date.now() + 11 * MIN);
    await settle();
    assert.equal(calls, 1, 'one heal per outage');
    assert.deepEqual(lines.map(l => l[1]).slice(1), ['[FeedHealth] Source down: L bluesky:jetstream']);
});

test('heal failing every retry: "Self-heal failed" then the existing alert, with bounded attempts', async () => {
    const now = Date.now();
    let calls = 0;
    fh.registerHealer('youtube:websub', async () => { calls++; throw new Error('hub said 500'); });
    failFor('youtube:websub', 'youtube', now);
    await fh.tick(fakeDb, now);
    await settle();
    assert.equal(calls, 3);
    assert.deepEqual(lines.map(l => [l[0], l[1]]), [
        ['warn', '[FeedHealth] Self-heal failed: L youtube:websub'],
        ['error', '[FeedHealth] Source down: L youtube:websub'],
    ]);
    assert.equal(lines[0][2].heal_error, 'hub said 500');
    assert.equal(lines[1][2].source, 'youtube:websub', 'the alert line keeps its fields (Loki rule FeedSourceDown)');
    assert.equal(fh.snapshot().find(x => x.key === 'youtube:websub').down, true);
});

test('a heal that works on the second try is ok; a hanging heal times out', async () => {
    let n = 0;
    const r1 = await fh.runHeal({ heal: async () => { n++; if (n < 2) throw new Error('not yet'); return true; } }, {}, { attempts: 3, delaysMs: [1], timeoutMs: 100 });
    assert.deepEqual(r1, { ok: true, attempts: 2, error: null });
    const r2 = await fh.runHeal({ heal: () => new Promise(() => {}) }, {}, { attempts: 2, delaysMs: [1], timeoutMs: 20 });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /timed out/);
    const r3 = await fh.runHeal({ heal: async () => false }, {}, { attempts: 1 });
    assert.equal(r3.ok, false);
});

test('an OK report ends the outage, so the next outage may heal again', async () => {
    let calls = 0;
    fh.registerHealer('kick:', async () => { calls++; return true; });
    const now = Date.now();
    failFor('kick:api', 'kick', now);
    await fh.tick(fakeDb, now); await settle();
    fh.reportOk('kick:api', {}, Date.now());
    failFor('kick:api', 'kick', Date.now() + 2 * 3600_000);
    await fh.tick(fakeDb, Date.now() + 2 * 3600_000); await settle();
    assert.equal(calls, 2);
});

test('prefix and function matchers; unregister', () => {
    const un = fh.registerHealer('tiktok:', async () => true, 'tt');
    fh.registerHealer((k) => k === 'x:y', async () => true, 'fn');
    assert.equal(fh.healerFor('tiktok:someone').name, 'tt');
    assert.equal(fh.healerFor('x:y').name, 'fn');
    assert.equal(fh.healerFor('twitter:a'), null);
    un();
    assert.equal(fh.healerFor('tiktok:someone'), null);
});

test('the recoveries call each feed module\'s own functions', async () => {
    const calls = [];
    const deps = {
        repairKickIds: async () => calls.push('repairKickIds'),
        ensureLiveSubscriptions: async () => { calls.push('ensureLiveSubscriptions'); return { subscribed: 1, failed: 0, already: 3 }; },
        fastLaneTick: async () => calls.push('fastLaneTick'),
        twitchFastLaneTick: async () => calls.push('twitchFastLaneTick'),
        forgetAppToken: () => calls.push('forgetAppToken'),
        ensureConduit: async () => calls.push('ensureConduit'),
        forgetTikTokUser: (u) => calls.push(`forget ${u}`),
        getUserProfile: async (u) => { calls.push(`profile ${u}`); return { secUid: 'x' }; },
        getUserVideos: async (u) => { calls.push(`videos ${u}`); return [{ id: 1 }]; },
    };
    const jetstream = { reconnect: async (why) => { calls.push(`reconnect ${why}`); return true; } };
    const websub = { renewAll: async (o) => { calls.push(`renewAll force=${o.force}`); return { renewed: 4, failed: 0, total: 4 }; } };
    const h = buildHealers({ jetstream, websub, deps });
    assert.equal(await h['bluesky:jetstream']({ key: 'bluesky:jetstream' }), true);
    assert.equal(await h['youtube:websub']({ key: 'youtube:websub' }), true);
    assert.equal(await h['kick:webhook']({ key: 'kick:webhook' }), true);
    assert.equal(await h['kick:api']({ key: 'kick:api' }), true);
    assert.equal(await h['twitch:helix']({ key: 'twitch:helix' }), true);
    assert.equal(await h['tiktok:']({ key: 'tiktok:someone' }), true);
    assert.deepEqual(calls, [
        'reconnect self-heal', 'renewAll force=true',
        'repairKickIds', 'ensureLiveSubscriptions',
        'repairKickIds', 'ensureLiveSubscriptions', 'fastLaneTick',
        'forgetAppToken', 'ensureConduit', 'twitchFastLaneTick',
        'forget someone', 'profile someone', 'videos someone',
    ]);
});

test('recoveries that do not work throw (so the alert still fires)', async () => {
    const deps = {
        repairKickIds: async () => {}, ensureLiveSubscriptions: async () => ({ error: 'no app token' }),
        getUserVideos: async () => [], forgetTikTokUser: () => {}, getUserProfile: async () => null,
    };
    const h = buildHealers({ jetstream: { reconnect: async () => false }, websub: { renewAll: async () => ({ renewed: 1, failed: 2, total: 3 }) }, deps });
    await assert.rejects(h['bluesky:jetstream']({}), /did not open/);
    await assert.rejects(h['youtube:websub']({}), /2 of 3/);
    await assert.rejects(h['kick:webhook']({ key: 'kick:webhook' }), /no app token/);
    await assert.rejects(h['tiktok:']({ key: 'tiktok:gone' }), /still no videos/);
    await assert.rejects(buildHealers({})['bluesky:jetstream']({}), /not running/);
});

test('registerFeedHealers wires every recovery into feed-health', () => {
    assert.equal(registerFeedHealers({ jetstream: {}, websub: {}, deps: {} }), 6);
    for (const k of ['bluesky:jetstream', 'youtube:websub', 'kick:webhook', 'kick:api', 'twitch:helix', 'tiktok:abc']) assert.ok(fh.healerFor(k), k);
    assert.equal(fh.healerFor('twitter:abc'), null);
    assert.equal(fh.healerFor('youtube:UCabc'), null, 'per-channel RSS has no recovery of its own');
    unregisterFeedHealers();
    assert.equal(fh.healerFor('kick:api'), null);
});

// ---------------------------------------------------------------- the real recovery functions of the feed modules
import { createJetstream } from '../core/feeds/bluesky-jetstream.js';
import { createYouTubeWebSub } from '../core/feeds/youtube-websub.js';

test('Jetstream reconnect(): drops the socket and resolves true once a new one is open', async () => {
    const made = [];
    class WS {
        constructor(url) { this.url = url; this.readyState = 0; made.push(this); }
        close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
    }
    const js = createJetstream({ WS, log: {}, refreshMs: 3_600_000, listDids: async () => ['did:plc:a'], onPost: async () => {},
        state: { get: async () => null, set: async () => {} } });
    await js.start();
    made[0].readyState = 1; made[0].onopen();
    const p = js.reconnect('test', { waitMs: 3000, pollMs: 10 });
    await until(() => made.length >= 2);   // the close schedules the reconnect (250 ms to 1 s; later on a loaded runner)
    assert.equal(made.length, 2, 'a new socket');
    made[1].readyState = 1; made[1].onopen();
    assert.equal(await p, true);
    // a socket that never opens: false after the wait
    const q = js.reconnect('test', { waitMs: 300, pollMs: 10 });
    assert.equal(await q, false);
    await js.stop();
    assert.equal(await js.reconnect('stopped'), false);
});

test('WebSub renewAll({ force: true }) re-subscribes every followed channel, fresh leases included', async () => {
    const prev = [process.env.DASHBOARD_URL, process.env.YOUTUBE_WEBSUB_SECRET];
    process.env.DASHBOARD_URL = 'https://example.test/'; process.env.YOUTUBE_WEBSUB_SECRET = 'x';
    try {
        const kv = new Map([['youtube:websub:UCGUXlIJlbuCG1siBndqg9og', String(Date.now() + 9 * 86400_000)]]);
        const db = { async execute(sql, a) {
            if (sql.includes('FROM youtube_feeds')) return [['UCyD5wbT9B9S0lk8TNxldmuA', 'UCGUXlIJlbuCG1siBndqg9og'].map(id => ({ id }))];
            if (sql.startsWith('SELECT v FROM feed_push_state')) return [kv.has(a[0]) ? [{ v: kv.get(a[0]) }] : []];
            throw new Error(sql);
        } };
        let posts = 0;
        const ws = createYouTubeWebSub({ db, onVideo: async () => 0, log: {}, fetchImpl: async () => { posts++; return { status: 202, text: async () => '' }; } });
        assert.deepEqual(await ws.renewAll(), { renewed: 1, failed: 0, total: 2 });
        assert.deepEqual(await ws.renewAll({ force: true }), { renewed: 2, failed: 0, total: 2 });
        assert.equal(posts, 3);
        const bad = createYouTubeWebSub({ db, onVideo: async () => 0, log: {}, fetchImpl: async () => ({ status: 500, text: async () => 'no' }) });
        assert.deepEqual(await bad.renewAll({ force: true }), { renewed: 0, failed: 2, total: 2 });
    } finally { [process.env.DASHBOARD_URL, process.env.YOUTUBE_WEBSUB_SECRET] = prev; }
});
