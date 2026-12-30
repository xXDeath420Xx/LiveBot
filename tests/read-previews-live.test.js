/*
 * Reading of "Post a test" for go-live posts (core/post-previews/go-live.js), 29 December 2026: what the stream check makes of the test.
 * Fails on 48312fcf3. Made-up ids, no network, no database.
 */
import { world, stream, ALL_CLEANUPS, G1, LIVE, PING, ALICE } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { asTest } from '../core/post-previews/index.js';

const CHANNEL = '100000000000000071', OTHER = '100000000000000072';
const goLive = { content: 'alice is live', embeds: [{ author: { name: 'alice is LIVE on Twitch!' }, title: 'Playing games', url: 'https://www.twitch.tv/alice' }], components: [] };
/** A server with one streamer, in whose channel somebody posted a test ten minutes ago. */
async function tested(channel, sub) {
    const w = await world({ guilds: [{ id: G1, channels: [channel], roles: [LIVE, PING], members: [ALICE] }], subscriptions: [{ subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: channel, ...sub }] });
    w.post(w.channels.get(channel), asTest(goLive, ALICE), { id: w.main.user.id, bot: true }, null);
    return w;
}
async function later(run) {
    const real = Date.now;
    Date.now = () => real() + 10 * 60_000;
    try { return await run(); } finally { Date.now = real; }
}
const isTest = (m) => /This is a test from the dashboard/.test(m?.content);

test('a server that marks ended streams: a go-live test does not become the post of a stream that ended', async () => {
    const w = await tested(CHANNEL, { edit_on_end: 1, delete_on_end: 0 });
    await later(() => w.cycle(1, { setup: ALL_CLEANUPS }));   // the scheduler looks for forgotten posts every 30 minutes
    const [left] = w.posts(CHANNEL);
    assert.ok(isTest(left), `it still says that it is a test, and is not "${left?.embeds[0]?.author?.name}, ${left?.embeds[0]?.title}"`);
});

test('nor when the same streamer goes live before that', async () => {
    const w = await tested(OTHER, { edit_on_end: 1, delete_on_end: 0 });
    w.live.set('alice', stream());
    await later(() => w.cycle());
    assert.deepEqual(w.posts(OTHER).filter((m) => m.embeds.length).map((m) => [m.embeds[0].author.name, isTest(m)]), [['alice is LIVE on Twitch!', true], ['alice is LIVE on Twitch!', false]]);
});
