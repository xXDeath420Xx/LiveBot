/*
 * "Rescan live" (LIVE-9, 29 December 2026). It took everybody for live and tried each offline streamer six times, over 20 minutes in
 * a large server; it wrote streams that never happened; and the page often heard "idle", from the dashboard process that did not run it.
 */
import { world, stream, G1, C1, LIVE, ALICE } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import platformCache from '../utils/platformCache.js';
import logger from '../utils/logger.js';
import { createCacheBus } from '../core/cache-bus.js';
import { createRescanJobs, RESCAN_TTL_MS } from '../dashboard/services/rescan-jobs.js';

logger.error = () => {}; logger.warn = () => {};   // what fails here fails on purpose

let n = 0;
/** A server that follows `count` Twitch channels. */
async function server(count) {
    const p = `r${++n}x`;
    const streamers = Array.from({ length: count }, (_, i) => ({ streamer_id: i + 1, platform: 'twitch', platform_user_id: String(9000 + i), username: `${p}${i}`, discord_user_id: i ? null : ALICE }));
    const w = await world({ streamers, subscriptions: streamers.map((s) => ({ subscription_id: s.streamer_id, guild_id: G1, streamer_id: s.streamer_id, announcement_channel_id: C1, live_role_id: LIVE })) });
    return { w, name: (i) => `${p}${i}` };
}

test('it asks who is live, all at once, and posts only those', async () => {
    const { w, name } = await server(130);
    w.live.set(name(0), stream()); w.live.set(name(120), stream());
    const r = await w.sm.rescanGuildStreamers(G1);
    assert.deepEqual([r.scope, r.scanned, r.noAnswer, r.announced, r.errors], [130, 130, 0, 2, 0]);
    assert.deepEqual(r.newlyLive.map((x) => x.username).sort(), [name(0), name(120)].sort());
    assert.equal(w.twitch.requests.length, 2, 'nobody is asked about twice');
    assert.equal(w.posts(C1).length, 2);
    assert.deepEqual(w.t.stream_uptime.map((u) => u.username).sort(), [name(0), name(120)].sort(), 'no history of streams that never were');

    const again = await w.sm.rescanGuildStreamers(G1);
    assert.deepEqual([again.announced, w.did('send').length], [0, 2]);
});

test('an answer from a moment ago is not good enough, unless that is what was asked for', async () => {
    const { w, name } = await server(1);
    await w.cycle();
    w.live.set(name(0), stream());
    assert.equal((await w.sm.rescanGuildStreamers(G1, { fresh: false })).announced, 0);
    assert.equal((await w.sm.rescanGuildStreamers(G1)).announced, 1);
});

test('when Twitch does not answer it says so, and nothing is written', async () => {
    const { w } = await server(3);
    w.twitch.fail = () => 500;
    const r = await w.sm.rescanGuildStreamers(G1);
    assert.deepEqual([r.scope, r.scanned, r.noAnswer, r.announced], [3, 0, 3, 0]);
    assert.deepEqual([w.calls, w.t.stream_uptime], [[], []]);
});

test('a scan does not mistake a post that has ended since the last scan for the post of a new stream', async () => {
    const { w, name } = await server(1);
    w.live.set(name(0), stream());
    await w.sm.rescanGuildStreamers(G1);
    // the bot process ends the post; this process does not hear about it
    w.t.live_announcements.length = 0;
    w.channels.get(C1).store.clear();
    w.live.set(name(0), stream({ started_at: new Date().toISOString() }));
    const r = await w.sm.rescanGuildStreamers(G1);
    assert.deepEqual([r.announced, w.posts(C1).length], [1, 1]);
});

test('every dashboard process knows how far the scan is', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });   // the clock stands still, so a busy machine changes nothing
    // two processes on one Redis channel
    const subs = [];
    const conn = () => ({ publish: async (ch, m) => { for (const s of subs) s('cf:test', m); }, subscribe: async () => {}, on: (_e, fn) => subs.push(fn) });
    const [a, b] = [createCacheBus({ origin: 'a', channel: 'cf:test' }), createCacheBus({ origin: 'b', channel: 'cf:test' })];
    await a.attach({ pub: conn(), sub: conn() }); await b.attach({ pub: conn(), sub: conn() });
    const [one, other] = [a, b].map((bus) => createRescanJobs({ register: bus.register, publish: bus.publish }));
    assert.equal(other.get(G1), null);
    one.set(G1, { status: 'running', startedAt: 5 });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(other.get(G1), { status: 'running', startedAt: 5 });
    one.set(G1, { status: 'done', startedAt: 5, finishedAt: 9, result: { scope: 3 } });
    await new Promise((r) => setImmediate(r));
    assert.equal(other.get(G1).result.scope, 3);
    t.mock.timers.tick(RESCAN_TTL_MS - 1);
    assert.deepEqual([one.get(G1)?.status, other.get(G1)?.status], ['done', 'done']);
    t.mock.timers.tick(1);
    assert.deepEqual([one.get(G1), other.get(G1)], [null, null], 'and forgets it again');
});
