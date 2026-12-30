/*
 * What a go-live post leaves behind when something comes between: a restart while it is being made, a moderator who deletes it, another
 * channel in the middle of the stream, a channel Discord takes no posts in, a server that keeps its posts.
 */
import { world, stream, discordError, ALL_CLEANUPS, G1, LIVE, PING, ALICE } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';

let n = 0;
/** One streamer in channels of their own, with a role to ping. show(): what stands in a channel. */
async function server({ channels = 1, sub = {}, announcements = () => [] } = {}) {
    const ids = Array.from({ length: channels }, () => `1000000000000006${String(++n).padStart(2, '0')}`);
    const w = await world({ guilds: [{ id: G1, channels: ids, roles: [LIVE, PING], members: [ALICE] }], announcements: announcements(ids[0]),
        subscriptions: [{ subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: ids[0], ping_role_id: PING, ...sub }] });
    w.live.set('alice', stream());
    return { w, ids, show: (i = 0) => w.posts(ids[i]).map((m) => (m.embeds.length ? m.embeds[0].author?.name : m.content)) };
}
const PINGED = `<@&${PING}>`, POST = 'alice is LIVE on Twitch!';

test('stopped between reserving a place and posting: the post goes out once the place is free again', async () => {
    const { w, show } = await server({ announcements: (channel_id) => [{ guild_id: G1, platform: 'twitch', username: 'alice', channel_id, message_id: 'PENDING', streamer_id: 1, discord_user_id: ALICE, created_at: new Date(Date.now() - 20_000) }] });
    await w.cycle(1, { setup: { isFirstPass: true } });
    assert.deepEqual(show(), [], 'it may still be sent by whoever reserved it');
    w.t.live_announcements[0].created_at = new Date(Date.now() - 6 * 60_000);
    await w.cycle(3, { setup: ALL_CLEANUPS });
    assert.deepEqual(show(), [PINGED, POST]);
});

test('a moderator deletes the post: it comes back without a second ping, and nothing is left after the stream', async () => {
    const { w, ids, show } = await server();
    await w.cycle();
    w.channels.get(ids[0]).store.delete(w.posts(ids[0]).find((m) => m.embeds.length).id);
    w.live.set('alice', { ...w.live.get('alice'), title: 'Another game' });
    await w.cycle(1, { redraw: true });
    assert.deepEqual(show(), [PINGED, POST]);
    w.live.clear();
    await w.cycle(8);
    assert.deepEqual(show(), []);
});

test('another channel is chosen in the middle of the stream: post and ping are there, and nothing in the old one', async () => {
    const { w, ids, show } = await server({ channels: 2 });
    await w.cycle();
    w.t.subscriptions[0].announcement_channel_id = ids[1];
    await w.cycle(2);
    assert.deepEqual([show(0), show(1)], [[], [PINGED, POST]]);
});

test('the last post could not be ended and a new stream begins: its ping goes, the new one has its own', async () => {
    const { w, ids, show } = await server();
    await w.cycle();
    w.posts(ids[0]).find((m) => m.embeds.length).delete = async () => { throw discordError(50013, 'Missing Permissions', 403); };
    w.live.clear();
    await w.cycle(7);
    w.live.set('alice', stream({ started_at: new Date(Date.now() + 120_000).toISOString() }));
    await w.cycle(2);
    assert.deepEqual(show().filter((x) => x === PINGED).length, 1);
});

test('Discord refuses the post: one ping at most, and it is taken back; once posts are allowed again, the ping comes with it', async () => {
    const { w, ids, show } = await server();
    const channel = w.channels.get(ids[0]), { send } = channel;
    channel.send = async (o) => { if (o.embeds?.length) throw discordError(50013, 'Missing Permissions', 403); return send(o); };
    const later = async (times) => { for (let i = 0; i < times; i++) { await w.cycle(1, { setup: ALL_CLEANUPS }); for (const a of w.t.live_announcements) a.created_at = new Date(Date.now() - 6 * 60_000); } };
    await later(4);
    assert.deepEqual([show(), w.did('send').length], [[], 1]);
    channel.send = send;
    await later(2);
    assert.deepEqual([...show()].sort(), [PINGED, POST].sort());
});

test('a server that keeps its posts keeps them through the clean-up and a restart; a forgotten post of somebody else still goes', async () => {
    const { w, ids, show } = await server({ sub: { delete_on_end: 0, edit_on_end: 0 } });
    await w.cycle();
    w.live.clear();
    await w.cycle(8);
    w.post(w.channels.get(ids[0]), { embeds: [{ author: { name: 'bob is LIVE on Twitch!' } }] }, { id: w.main.user.id, bot: true }, null);
    const real = Date.now;
    Date.now = () => real() + 10 * 60_000;
    try { await w.cycle(1, { setup: ALL_CLEANUPS }); w.restart(); await w.cycle(1, { setup: { isFirstPass: true } }); } finally { Date.now = real; }
    assert.deepEqual(show(), [POST]);
});
