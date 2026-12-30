/*
 * Whose posts end, and when (LIVE-42 and LIVE-43, 29 December 2026). Somebody who was paused or removed while live kept a post that
 * says LIVE, and the live role; and the clean-up could take the post of another alert bot, because that one writes "is LIVE on" too.
 */
import { world, stream, ALL_CLEANUPS, MAIN_BOT, G1, C1, C2, LIVE, PING, ALICE, BOB } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import logger from '../utils/logger.js';

logger.warn = () => {};
const title = (m) => m.embeds[0]?.author?.name || m.content;
const sub = (o = {}) => ({ subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: C1, live_role_id: LIVE, ping_role_id: PING, ...o });
const two = (a, b) => [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username: a, discord_user_id: ALICE }, { streamer_id: 2, platform: 'twitch', platform_user_id: '502', username: b, discord_user_id: BOB }];
const minute = (w, n = 1) => w.cycle(n, { setup: {} });

test('somebody who is paused or removed while live: the post, its ping and the live role go with the next check, nobody else\'s', async () => {
    for (const [i, how] of [['paused', (w) => { w.t.subscriptions[0].paused = 1; }], ['removed', (w) => { w.t.subscriptions.shift(); }]].entries()) {
        const w = await world({ streamers: two(`ann${i}`, `ben${i}`), subscriptions: [sub(), sub({ subscription_id: 2, streamer_id: 2, announcement_channel_id: C2 })] });
        w.live.set(`ann${i}`, stream()); w.live.set(`ben${i}`, stream());
        await minute(w, 2);
        assert.equal(w.posts(C1).length, 2);
        how[1](w);
        await minute(w);
        assert.deepEqual(w.posts(C1), [], `${how[0]}: the post and its ping`);
        assert.deepEqual(w.did('role-'), [['role-', ALICE, LIVE]], how[0]);
        assert.deepEqual(w.posts(C2).map(title), [`<@&${PING}>`, `ben${i} is LIVE on Twitch!`]);
        const done = w.calls.length;
        await minute(w, 8);
        assert.equal(w.calls.length, done, 'and that is all');
        assert.deepEqual(w.t.live_role_grants.map((g) => g.user_id), [BOB]);
    }
});

test('one of two subscriptions removed: that post ends with the stream, not before and not never', async () => {
    const w = await world({ streamers: two('cat', 'x').slice(0, 1), subscriptions: [sub({ ping_role_id: null }), sub({ subscription_id: 2, announcement_channel_id: C2, ping_role_id: null })] });
    w.live.set('cat', stream());
    await minute(w);
    assert.deepEqual([w.posts(C1).length, w.posts(C2).length], [1, 1]);
    w.t.subscriptions.pop();
    await minute(w, 3);
    assert.deepEqual([w.posts(C1).length, w.posts(C2).length], [1, 1], 'still live');
    w.live.clear();
    await minute(w, 5);
    assert.deepEqual([w.posts(C1).length, w.posts(C2).length], [1, 1]);
    await minute(w);
    assert.deepEqual([w.posts(C1), w.posts(C2), w.t.live_announcements], [[], [], []]);
});

test('a post that is being made is not swept away', async () => {
    const w = await world({ streamers: two('dan', 'x').slice(0, 1), subscriptions: [] });
    w.t.live_announcements.push({ id: 1, guild_id: G1, platform: 'twitch', username: 'dan', channel_id: C1, message_id: 'PENDING', streamer_id: 1, created_at: new Date(), offline_check_count: 0 });
    await minute(w);
    assert.equal(w.t.live_announcements.length, 1);
});

test('only our own leftover posts are cleaned up: another alert bot in the same channel is left alone', async () => {
    const live = (name) => ({ embeds: [{ author: { name: `${name} is LIVE on Twitch!` } }] });
    const setup = async (name) => {
        const w = await world({ streamers: two(name, 'x').slice(0, 1), subscriptions: [sub({ ping_role_id: null })] });
        const c = w.channels.get(C1);
        const other = '100000000000000955';
        const theirs = [w.post(c, live(name), { id: other, bot: true }, null), w.post(c, live(name), { id: '100000000000000956', bot: true }, '100000000000000956')];
        theirs[1].applicationId = other;
        const typedIn = w.post(c, live(name), { id: '100000000000000957', bot: true }, '100000000000000957');   // a webhook somebody made by hand
        const ours = [w.post(c, live(name), { id: MAIN_BOT, bot: true }, null), w.post(c, live(name), { id: '100000000000000958', bot: true }, '100000000000000958')];
        ours[1].applicationId = MAIN_BOT;
        return { w, keep: [...theirs, typedIn].map((m) => m.id), ours: ours.map((m) => m.id) };
    };
    // the regular clean-up of the channel
    const a = await setup('eve');
    await a.w.cycle(1, { setup: ALL_CLEANUPS });
    assert.deepEqual(a.w.posts(C1).map((m) => m.id), a.keep);
    // the look around before a new post
    const b = await setup('fay');
    b.w.live.set('fay', stream());
    await b.w.cycle();
    const left = b.w.posts(C1).map((m) => m.id);
    assert.deepEqual(left.slice(0, 3), b.keep);
    assert.equal(left.length, 4, 'and one new post');
    assert.ok(!b.ours.includes(left[3]));
});

test('a post that was sent this very moment is not taken for a leftover, one from before is', async () => {
    const w = await world({ streamers: two('gil', 'x').slice(0, 1), subscriptions: [sub({ ping_role_id: null })] });
    const [fresh, old] = [0, 600_000].map((age) => {
        const m = w.post(w.channels.get(C1), { embeds: [{ author: { name: 'gil is LIVE on Twitch!' } }] }, { id: MAIN_BOT, bot: true }, null);
        m.createdTimestamp = Date.now() - age;
        return m.id;
    });
    await w.sm.performCycleSetup(w.main, { shouldRunUntrackedCleanup: true });
    assert.deepEqual(w.posts(C1).map((m) => m.id), [fresh]);
    assert.notEqual(fresh, old);
});
