/*
 * What Twitch does not answer is not known, which is not "offline" (LIVE-6 and LIVE-20, 29 December 2026). One failed question
 * used to take the live role from people who were live; channels were asked about one at a time, until Twitch refused.
 * The real check and the real announcer run here (tests/fixtures/live-posts.js).
 */
import { world, stream, G1, G2, C1, C2, C3, LIVE, ALICE } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import platformCache from '../utils/platformCache.js';
import logger from '../utils/logger.js';

logger.error = () => {}; logger.warn = () => {};   // what fails here fails on purpose

/** Names of their own per test: the stream history remembers who was live between them. */
let n = 0;
const person = () => { const username = `person${++n}`; return { username, streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username, discord_user_id: ALICE }] }; };
const counts = (w) => ({ send: w.did('send').length, delete: w.did('delete').length, add: w.did('role+').length, take: w.did('role-').length });
const offline = (w) => w.t.live_announcements.map((a) => a.offline_check_count);

test('while Twitch does not answer, nothing is taken and nothing is counted', async () => {
    for (const status of [429, 500, 401]) {
        const p = person();
        const w = await world(p);
        w.live.set(p.username, stream());
        await w.cycle();
        w.twitch.fail = () => status;
        w.twitch.requests.length = 0;
        await w.cycle(12);
        assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 }, `after ${status}`);
        assert.deepEqual(offline(w), [0]);
        assert.equal(w.twitch.requests.length, 12, 'one question per check, not one more per channel');
        w.twitch.fail = null;
        await w.cycle(2);
        assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 });
    }
});

test('the live role is taken after six offline answers in a row, together with the post', async () => {
    const p = person();
    const w = await world(p);
    const s = stream();
    w.live.set(p.username, s);
    await w.cycle();
    w.live.clear();
    await w.cycle(5);
    assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 });
    w.live.set(p.username, s);
    await w.cycle();
    w.live.clear();
    await w.cycle(3);
    w.twitch.fail = () => 500;
    await w.cycle(4);
    w.twitch.fail = null;
    await w.cycle(2);
    assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 }, 'five since the last time it was live; the failed ones do not count');
    await w.cycle();
    assert.deepEqual(counts(w), { send: 1, delete: 1, add: 1, take: 1 });
    await w.cycle(8);
    assert.deepEqual(counts(w), { send: 1, delete: 1, add: 1, take: 1 });
});

test('somebody with two channels keeps the role while the one they were live on gives no answer', async () => {
    const p = person();
    const kick = { streamer_id: 2, platform: 'kick', platform_user_id: '9', username: `${p.username}k`, discord_user_id: ALICE };
    const w = await world({ streamers: [...p.streamers, kick], subscriptions: [
        { subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: C1, live_role_id: LIVE }, { subscription_id: 2, guild_id: G1, streamer_id: 2, announcement_channel_id: C2, live_role_id: LIVE }] });
    // Kick: offline, always answered
    const ask = platformCache.get;
    platformCache.get = async (platform, ...rest) => (platform === 'kick' ? false : ask.call(platformCache, platform, ...rest));
    try {
        w.live.set(p.username, stream());
        await w.cycle();
        w.twitch.fail = () => 503;
        await w.cycle(9);
        assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 });
        w.twitch.fail = null; w.live.clear();
        await w.cycle(6);
        assert.deepEqual(counts(w), { send: 1, delete: 1, add: 1, take: 1 }, 'both say offline: taken');

        // a channel that never answers and was never live does not hold the role back
        platformCache.get = async (platform, ...rest) => { if (platform === 'kick') throw new Error('no answer'); return ask.call(platformCache, platform, ...rest); };
        w.live.set(p.username, stream({ started_at: new Date(Date.now() + 1000).toISOString() }));
        await w.cycle(2);
        w.live.clear();
        await w.cycle(6);
        assert.equal(counts(w).take, 2);
    } finally { platformCache.get = ask; }
});

test('"live" without any details is no end of a stream', async () => {
    const kick = { streamer_id: 1, platform: 'kick', platform_user_id: '9', username: 'kicker', discord_user_id: ALICE };
    const w = await world({ streamers: [kick] });
    const ask = platformCache.get;
    let details = { title: 'A stream', started_at: new Date(Date.now() - 60_000).toISOString() };
    platformCache.get = async (platform, method) => (method === 'isLive' ? true : details);
    try {
        await w.cycle();
        assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 });
        details = null;
        await w.cycle(8);
        assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 });
        assert.deepEqual(offline(w), [0]);
    } finally { platformCache.get = ask; }
});

test('a push or a targeted check never ends anything, however often it comes', async () => {
    const p = person();
    const w = await world(p);
    w.live.set(p.username, stream());
    await w.cycle();
    w.live.clear();
    for (let i = 0; i < 9; i++) { platformCache.cache.clear(); await w.sm.checkStreamerNow(1); }
    for (let i = 0; i < 9; i++) { platformCache.cache.clear(); await w.sm.checkStreamers(w.main, { onlyStreamerIds: new Set(['1']) }); }
    assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 });
    assert.deepEqual(offline(w), [0]);
    await w.cycle(6);
    assert.deepEqual(counts(w), { send: 1, delete: 1, add: 1, take: 1 });
});

test('Twitch is asked about 100 channels at a time, by id, once for all bots', async () => {
    const many = Array.from({ length: 250 }, (_, i) => ({ streamer_id: i + 1, platform: 'twitch', platform_user_id: String(7000 + i), username: `many${i}` }));
    const w = await world({
        guilds: [{ id: G1, channels: [C1], roles: [LIVE], members: [] }, { id: G2, channels: [C3], members: [] }], streamers: many,
        subscriptions: [...many.map((s, i) => ({ subscription_id: i + 1, guild_id: G1, streamer_id: s.streamer_id, announcement_channel_id: C1 })),
            ...many.slice(0, 40).map((s, i) => ({ subscription_id: 1000 + i, guild_id: G2, streamer_id: s.streamer_id, announcement_channel_id: C3 }))],
        bots: [{ botId: '77', guilds: [G2] }], mapping: [{ guild_id: G2, bot_id: '77' }],
    });
    w.live.set('many3', stream()); w.live.set('many249', stream());
    await w.cycle();
    const asked = w.twitch.requests.map((r) => new URL(r, 'https://x.invalid').searchParams.getAll('user_id').length);
    assert.deepEqual(asked, [100, 100, 50], 'three questions, and none for the second bot');
    assert.equal(w.posts(C1).length, 2);
    assert.equal(w.posts(C3).length, 1);

    // one of the three is refused: those channels are left alone, the rest is checked as usual
    w.twitch.requests.length = 0;
    w.live.delete('many249'); w.live.set('many150', stream());
    w.twitch.fail = (u) => (u.searchParams.getAll('user_id').includes('7003') ? 500 : null);
    await w.cycle(6);
    assert.deepEqual(w.posts(C1).map((m) => m.embeds[0].author.name).sort(), ['many150 is LIVE on Twitch!', 'many3 is LIVE on Twitch!']);

    // refused for asking too much: the other questions wait for the next check
    w.twitch.requests.length = 0;
    w.twitch.fail = () => 429;
    platformCache.cache.clear();
    await w.sm.checkStreamers(w.main, { currentPass: 1 });
    assert.equal(w.twitch.requests.length, 1);
});

test('the check a minute after a push reads what the push found out', async () => {
    const p = person();
    const w = await world(p);
    // Twitch shows the stream a few seconds after it announced it; the push waits for that
    setTimeout(() => w.live.set(p.username, stream()), 500);
    await w.sm.checkStreamerNow(1, { forceLive: true });
    assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 });
    await w.sm.checkStreamers(w.main, { currentPass: 2 });
    assert.deepEqual(counts(w), { send: 1, delete: 0, add: 1, take: 0 });
    assert.deepEqual(offline(w), [0]);
});
