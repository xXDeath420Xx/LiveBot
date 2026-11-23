/*
 * Adaptive polling (core/feeds/adaptive-scheduler.js), feed health (core/feeds/feed-health.js) and the go-live
 * fan-out choice (core/feeds/fanout.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { nextInterval, withJitter, runPool, createAdaptivePoller } from '../core/feeds/adaptive-scheduler.js';
import { reportOk, reportFail, evaluate, snapshot, _reset } from '../core/feeds/feed-health.js';
import { clientsForGuilds } from '../core/feeds/fanout.js';
import { groupXSources, X_INTERVALS } from '../core/feeds/x-poller.js';

const H = 3600_000;

test('intervals: live is fastest, recent posters are fast, quiet accounts slow, failures back off', () => {
    const now = Date.parse('2026-11-21T12:00:00Z');
    const o = { now, min: 30_000, base: 90_000, max: 300_000, hotMs: 6 * H, coldMs: 7 * 24 * H };
    assert.equal(nextInterval({ ...o, live: true, lastPostAt: now - 100 * H }), 30_000);
    assert.equal(nextInterval({ ...o, lastPostAt: now }), 30_000);
    assert.equal(nextInterval({ ...o, lastPostAt: now - 3 * H }), 60_000);
    assert.equal(nextInterval({ ...o, lastPostAt: now - 24 * H }), 90_000);
    assert.equal(nextInterval({ ...o, lastPostAt: now - 30 * 24 * H }), 300_000);
    assert.equal(nextInterval({ ...o, lastPostAt: null }), 300_000);
    assert.equal(nextInterval({ ...o, failures: 1, live: true }), 180_000);
    assert.equal(nextInterval({ ...o, failures: 5 }), 300_000);
});

test('jitter stays within +/- 15 %', () => {
    assert.equal(withJitter(100_000, 0.15, () => 0), 85_000);
    assert.equal(withJitter(100_000, 0.15, () => 1), 115_000);
    assert.equal(withJitter(100_000, 0.15, () => 0.5), 100_000);
});

test('runPool never runs more than the limit at once and keeps result order', async () => {
    let active = 0; let peak = 0;
    const res = await runPool([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
        active++; peak = Math.max(peak, active);
        await new Promise(r => setTimeout(r, 5 + (n % 3)));
        active--;
        if (n === 4) throw new Error('four');
        return n * 2;
    });
    assert.equal(peak, 3);
    assert.deepEqual(res.map(r => r.status === 'fulfilled' ? r.value : r.reason.message), [2, 4, 6, 'four', 10, 12, 14]);
});

test('the poller runs due sources, spaces them by their interval and backs off a failing one', async () => {
    let t = 1_000_000;
    const runs = [];
    const p = createAdaptivePoller({
        name: 'T', now: () => t, rand: () => 0.5, tickMs: 1000, listTtlMs: 60_000, concurrency: 2, log: {},
        list: async () => [{ key: 'a' }, { key: 'b' }],
        run: async (it) => { runs.push(`${it.key}@${t}`); if (it.key === 'b') throw new Error('down'); return { lastPostAt: t }; },
        interval: (it, st) => (st.failures ? 40_000 : 10_000),
    });
    await p.refresh(true);
    for (const st of p.state.values()) st.nextAt = t; // due now
    await p.tick();
    assert.deepEqual(runs.sort(), ['a@1000000', 'b@1000000']);
    assert.equal(p.state.get('a').nextAt, t + 10_000);
    assert.equal(p.state.get('b').failures, 1);
    assert.equal(p.state.get('b').nextAt, t + 40_000);
    t += 10_000; runs.length = 0;
    await p.tick();
    assert.deepEqual(runs, ['a@1010000']);
    p.poke('b'); runs.length = 0;
    await p.tick();
    assert.deepEqual(runs, ['b@1010000']);
});

test('X sources: one per account across servers, last post from the cursor id, live from a matching stream', () => {
    const src = groupXSources([
        { id: 1, twitter_username: '@WolfzGangz', last_tweet_id: '2123588637648662648' },
        { id: 2, twitter_username: 'wolfzgangz', last_tweet_id: null },
        { id: 3, twitter_username: 'ace_squall', last_tweet_id: '2124090884949970990' },
    ], new Set(['ace_squall']));
    assert.equal(src.length, 2);
    const w = src.find(s => s.username === 'wolfzgangz');
    assert.equal(w.feeds.length, 2);
    assert.ok(w.lastPostAt > Date.parse('2026-11-01'));
    assert.equal(src.find(s => s.username === 'ace_squall').live, true);
    assert.equal(X_INTERVALS.min, 30_000);
});

test('feed health: down after enough failures and time, once; recovered after a good check', () => {
    _reset();
    const t0 = Date.parse('2026-11-21T12:00:00Z');
    reportOk('twitter:wolfzgangz', { platform: 'twitter', label: 'X @wolfzgangz' }, t0);
    for (let i = 1; i <= 3; i++) reportFail('twitter:wolfzgangz', new Error('FxTwitter 404'), {}, t0 + i * 60_000);
    let s = snapshot();
    assert.deepEqual(evaluate(s, t0 + 5 * 60_000), [], 'not down yet: only 5 minutes since the last good check');
    const downs = evaluate(s, t0 + 25 * 60_000);
    assert.equal(downs.length, 1);
    assert.equal(downs[0].type, 'down');
    assert.deepEqual(evaluate(s, t0 + 26 * 60_000), [], 'reported once per outage');
    // recovery: the module state is what evaluate sees after a good check
    reportOk('twitter:wolfzgangz', {}, t0 + 27 * 60_000);
    s = snapshot().map(x => ({ ...x, down: true, downSince: t0 + 25 * 60_000 }));
    const rec = evaluate(s, t0 + 27 * 60_000);
    assert.equal(rec[0].type, 'recovered');
    assert.equal(rec[0].downFor, 2 * 60_000);
    _reset();
});

test('a source that never worked counts from its first failure', () => {
    _reset();
    const t0 = Date.parse('2026-11-21T12:00:00Z');
    for (let i = 0; i < 3; i++) reportFail('bluesky:jetstream', 'cannot connect', { platform: 'bluesky' }, t0 + i * 1000);
    assert.equal(evaluate(snapshot(), t0 + 11 * 60_000).length, 1);
    _reset();
});

test('go-live fan-out: only the bots that own the streamer\'s servers', () => {
    const def = { isDefaultBot: true, botId: null, name: 'main' };
    const kuma = { isDefaultBot: false, botId: '111', name: 'kuma' };
    const vinny = { isDefaultBot: false, botId: '222', name: 'vinny' };
    const other = { isDefaultBot: false, botId: '333', name: 'other' };
    const all = [def, kuma, vinny, other];
    const mapping = new Map([['g-kuma', '111'], ['g-vinny', '222']]);
    assert.deepEqual(clientsForGuilds(all, ['g-kuma', 'g-main'], mapping).map(c => c.name), ['kuma', 'main']);
    assert.deepEqual(clientsForGuilds(all, ['g-vinny', 'g-vinny'], mapping).map(c => c.name), ['vinny']);
    assert.deepEqual(clientsForGuilds(all, [], mapping), []);
    // a mapped bot that is not running: every client decides, as before
    assert.equal(clientsForGuilds(all, ['g-x'], new Map([['g-x', '999']])).length, 4);
});
