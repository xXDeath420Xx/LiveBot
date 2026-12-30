/*
 * What servers see of a stream, through the real check and the real announcer (tests/fixtures/live-posts.js): one post and one
 * ping per stream, no post taken from somebody who is still live, and the old rules for the end of a stream.
 */
import { world, stream, ALL_CLEANUPS, G1, G2, C1, C2, C3, LIVE, PING, ALICE } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';

const title = (m) => m.embeds[0]?.author?.name || m.content;
const sub = (o = {}) => ({ subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: C1, live_role_id: LIVE, ...o });

test('one post and one ping for a stream, however often it is checked', async () => {
    const w = await world({ subscriptions: [sub({ ping_role_id: PING })] });
    await w.cycle(3);
    assert.deepEqual(w.calls, [], 'nobody is live yet');
    w.live.set('alice', stream());
    await w.cycle(4);
    await w.cycle(1, { redraw: true });
    assert.deepEqual(w.posts(C1).map(title), [`<@&${PING}>`, 'alice is LIVE on Twitch!']);
    assert.equal(w.did('send').length, 2);
    assert.deepEqual(w.unknownSql, []);
});

test('a new title is an edit of the same post, never a second one', async () => {
    const w = await world({ subscriptions: [sub({ ping_role_id: PING })] });
    const s = stream();
    w.live.set('alice', s);
    await w.cycle();
    w.live.set('alice', { ...s, title: 'Something else' });
    await w.cycle(5, { redraw: true });
    assert.equal(w.did('send').length, 2);
    assert.equal(w.posts(C1)[1].embeds[0].title, 'Something else');
});

test('the post goes after six offline answers in a row, not before; five and back is nothing', async () => {
    const w = await world({ subscriptions: [sub({ ping_role_id: PING })] });
    const s = stream();
    w.live.set('alice', s);
    await w.cycle();
    w.live.delete('alice');
    await w.cycle(5);
    assert.equal(w.posts(C1).length, 2);
    w.live.set('alice', s);
    await w.cycle();
    w.live.delete('alice');
    await w.cycle(5);
    assert.equal(w.posts(C1).length, 2, 'the count starts again');
    assert.equal(w.did('send').length, 2);
    await w.cycle();
    assert.deepEqual(w.posts(C1), [], 'the post and its ping are gone');
    assert.deepEqual(w.t.live_announcements, []);
});

test('at the end the post is rewritten or kept where the server chose that', async () => {
    const w = await world({ guilds: [{ id: G1, channels: [C1, C2], roles: [LIVE], members: [ALICE] }],
        streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username: 'alice' }, { streamer_id: 2, platform: 'twitch', platform_user_id: '502', username: 'bobby' }],
        subscriptions: [sub({ edit_on_end: 1 }), sub({ subscription_id: 2, streamer_id: 2, announcement_channel_id: C2, delete_on_end: 0 })] });
    w.live.set('alice', stream()); w.live.set('bobby', stream());
    await w.cycle();
    w.live.clear();
    await w.cycle(6);
    assert.deepEqual(w.posts(C1).map(title), ['alice was LIVE on Twitch']);
    assert.deepEqual(w.posts(C2).map(title), ['bobby is LIVE on Twitch!']);
    await w.cycle(3);
    assert.equal(w.did('send').length, 2);
});

test('a stream that starts again after the post was removed gets one new post', async () => {
    const w = await world();
    w.live.set('alice', stream());
    await w.cycle();
    w.live.delete('alice');
    await w.cycle(6);
    w.live.set('alice', stream({ started_at: new Date(Date.now() - 5_000).toISOString() }));
    await w.cycle(3);
    assert.equal(w.did('send').length, 2);
    assert.deepEqual(w.posts(C1).map(title), ['alice is LIVE on Twitch!']);
});

test('the same stream is not announced again after its post was lost', async () => {
    const w = await world();
    w.live.set('alice', stream({ started_at: new Date(Date.now() - 30 * 3600_000).toISOString() }));
    await w.cycle();
    assert.equal(w.did('send').length, 1);
    w.t.live_announcements.length = 0;
    w.restart();
    await w.cycle(3);
    assert.equal(w.did('send').length, 1);
});

test('a push and the minute check at the same moment make one post; each server gets its own from its own bot', async () => {
    const w = await world({
        guilds: [{ id: G1, channels: [C1], roles: [LIVE], members: [ALICE] }, { id: G2, channels: [C3], members: [] }],
        subscriptions: [sub(), sub({ subscription_id: 2, guild_id: G2, announcement_channel_id: C3, live_role_id: null })],
        bots: [{ botId: '77', guilds: [G2] }], mapping: [{ guild_id: G2, bot_id: '77' }],
    });
    w.live.set('alice', stream());
    await Promise.all([w.sm.checkStreamerNow(1, { forceLive: true }), w.cycle()]);
    await w.cycle(2);
    assert.equal(w.posts(C1).length, 1);
    assert.equal(w.posts(C3).length, 1);
    assert.equal(w.did('send').length, 2);
    assert.notEqual(w.posts(C1)[0].author.id, w.posts(C3)[0].author.id);
});

test('the live role is given while live and taken after the stream', async () => {
    const w = await world();
    w.live.set('alice', stream());
    await w.cycle(2);
    assert.deepEqual(w.did('role+'), [['role+', ALICE, LIVE]]);
    w.live.delete('alice');
    await w.cycle(7);
    assert.deepEqual(w.did('role-'), [['role-', ALICE, LIVE]]);
    assert.deepEqual(w.t.live_role_grants, []);
});

/** A streamer of its own per test: the stream history remembers who was live between them. */
const other = (username) => ({ streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username, discord_user_id: ALICE }] });
const HOUR = 3600_000;

test('somebody who has been live for more than a day keeps the post through the nightly clean-up', async () => {
    const { CleanupScheduler } = await import('../jobs/cleanup-scheduler.js');
    const w = await world({ ...other('marathon'), subscriptions: [sub({ ping_role_id: PING })] });
    w.live.set('marathon', stream({ started_at: new Date(Date.now() - 30 * HOUR).toISOString() }));
    await w.cycle();
    w.t.live_announcements[0].created_at = new Date(Date.now() - 30 * HOUR);
    const before = w.posts(C1).map((m) => m.id);
    await new CleanupScheduler().runCleanup();
    await w.cycle(3, { setup: ALL_CLEANUPS });
    w.restart();
    await w.cycle(2, { setup: { ...ALL_CLEANUPS, isFirstPass: true } });
    assert.deepEqual(w.posts(C1).map((m) => m.id), before);
    assert.deepEqual([w.did('send').length, w.did('edit').length, w.did('delete').length], [2, 0, 0]);
});

test('a post no check reaches any more ends when nobody saw that stream live for a day, not on the first pass after a start', async () => {
    const make = async (username, seenHoursAgo) => {
        const w = await world({ ...other(username), subscriptions: [sub({ announcement_channel_id: C2 })] });
        const old = w.post(w.channels.get(C1), { embeds: [{ author: { name: `${username} is LIVE on Twitch!` } }] }, { id: w.main.user.id, bot: true }, null);
        w.t.live_announcements.push({ id: 1, guild_id: G1, platform: 'twitch', username, channel_id: C1, message_id: old.id, streamer_id: 1, created_at: new Date(Date.now() - 40 * HOUR), offline_check_count: 0, delete_on_end: 1, edit_on_end: 0 });
        w.t.stream_uptime.push({ id: 9, streamer_id: 1, platform: 'twitch', username, last_seen_at: new Date(Date.now() - seenHoursAgo * HOUR), open_key: null });
        return w;
    };
    const over = await make('longgone', 26);
    await over.cycle(1, { setup: { isFirstPass: true, shouldRunStaleCleanup: true } });
    assert.equal(over.posts(C1).length, 1, 'right after a start nothing is known yet');
    await over.cycle(1, { setup: { shouldRunStaleCleanup: true } });
    assert.deepEqual([over.posts(C1), over.t.live_announcements], [[], []]);

    const recent = await make('justseen', 3);
    await recent.cycle(2, { setup: { shouldRunStaleCleanup: true } });
    assert.equal(recent.posts(C1).length, 1);
});
