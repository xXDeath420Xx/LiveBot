/*
 * Go-live posts in the streamer's name need a webhook (LIVE-34, 29 December 2026). Without the permission nothing was posted at all,
 * and an edit that failed for any reason sent a second post with a second ping.
 */
import { world, stream, discordError, G1, LIVE, PING, ALICE } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import logger from '../utils/logger.js';
import { findProblems } from '../core/perm-drift-logic.js';

logger.warn = () => {};
const HOOK = '100000000000000801';
let n = 0;
/** A server whose posts are in the streamer's name, with a webhook of ours in the channel. A channel of its own each time (see the fixture). */
async function server({ noWebhooks = false, text = null } = {}) {
    const username = `hook${++n}`;
    const channel = `1000000000000005${String(n).padStart(2, '0')}`;
    const g = { id: G1, channels: [channel], roles: [LIVE, PING], members: [ALICE], noWebhooks, webhooks: [{ id: HOOK, channelId: channel }] };
    const w = await world({ guilds: [g], guildRows: { [G1]: { use_webhook_persona: 1 } },
        streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username, discord_user_id: ALICE }],
        subscriptions: [{ subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: channel, ping_role_id: PING, custom_message: text }] });
    const s = stream();
    w.live.set(username, s);
    const posts = () => w.posts(channel);
    return { w, g, username, channel, posts, post: () => posts().filter((m) => m.embeds.length), pings: () => posts().filter((m) => m.content === `<@&${PING}>`).length,
        retitle: (title) => w.live.set(username, { ...s, title }), offline: () => w.live.clear(), check: (k = 1) => w.cycle(k, { redraw: true }) };
}

test('with a webhook the post is in the streamer\'s name, and a new title is an edit of it', async () => {
    const { post, pings, username, retitle, check } = await server();
    await check();
    assert.deepEqual(post().map((m) => [m.webhookId, m.username]), [[HOOK, username]]);
    retitle('Something else');
    await check(3);
    assert.deepEqual([post().length, pings(), post()[0].embeds[0].title], [1, 1, 'Something else']);
});

test('without the permission the bot posts it, once, edits it, and ends it', async () => {
    const { w, g, post, pings, posts, retitle, offline, check } = await server({ noWebhooks: true });
    await check(2);
    assert.deepEqual(post().map((m) => [m.webhookId, m.author.id]), [[null, w.main.user.id]]);
    retitle('Something else');
    await check(2);
    assert.equal(post()[0].embeds[0].title, 'Something else');
    // staff give the permission during the stream: the post the bot wrote stays the post
    g.noWebhooks = false; w.forgetWebhooks();
    retitle('A third title');
    await check(2);
    assert.deepEqual([post().length, pings(), post()[0].webhookId, post()[0].embeds[0].title], [1, 1, null, 'A third title']);
    offline();
    await check(6);
    assert.deepEqual(posts(), []);
    assert.equal(w.did('send').length, 2);
});

test('a post in the streamer\'s name is never doubled when it cannot be edited', async () => {
    const fails = [
        ['the permission is taken away', ({ g, w }) => { g.noWebhooks = true; w.forgetWebhooks(); }],
        ['staff delete the webhook', ({ g, w }) => { g.webhooks.length = 0; w.forgetWebhooks(); g.noWebhooks = true; }],
        ['staff replace the webhook', ({ g, w, channel }) => { g.webhooks.splice(0, 1, { id: '100000000000000802', channelId: channel }); w.forgetWebhooks(); }, 'edit'],
        ['the deleted webhook is still remembered', ({ g }) => { g.webhooks.length = 0; }, 'edit'],
        ['Discord does not answer', ({ w }) => { w.webhookFails = () => discordError(0, 'Internal Server Error', 500); }, 'edit'],
        ['the connection breaks', ({ w }) => { w.webhookFails = () => new Error('socket hang up'); }, 'edit'],
    ];
    for (const [name, happens, tried] of fails) {
        const s = await server();
        await s.check();
        happens(s);
        s.w.hookTries.length = 0;
        s.retitle('Something else');
        await s.check(3);
        assert.deepEqual([s.post().length, s.pings(), s.w.did('send').length], [1, 1, 2], name);
        assert.equal(s.w.hookTries.includes('edit'), tried === 'edit', `${name}: the edit was tried`);
        assert.ok(!s.w.hookTries.includes('send'), name);
    }
});

test('a post that somebody deleted by hand comes back, as before', async () => {
    const { w, channel, post, check, retitle } = await server();
    await check();
    w.channels.get(channel).store.delete(post()[0].id);
    retitle('Something else');
    await check(2);
    assert.deepEqual(post().map((m) => m.embeds[0].title), ['Something else']);
});

test('a webhook that is refused when a stream starts: the bot posts, with one ping; an unclear error is not answered with a second post', async () => {
    const gone = await server({ text: '{everyone} {username} is live' });
    await gone.w.cycle();                       // the webhook is remembered now
    const { content, allowedMentions } = gone.post()[0];
    assert.match(content, /^@everyone hook/);
    gone.offline(); await gone.check(6);
    gone.g.webhooks.length = 0;
    gone.w.live.set(gone.username, stream({ started_at: new Date().toISOString() }));
    const before = gone.w.did('send').length;
    await gone.check(2);
    assert.deepEqual([gone.post().map((m) => m.webhookId), gone.pings(), gone.w.did('send').length - before], [[null], 1, 2]);
    // what the server wrote into its text notifies the same people, whoever sends the post
    assert.deepEqual([gone.post()[0].content, gone.post()[0].allowedMentions], [content, allowedMentions]);

    const unclear = await server();
    unclear.w.webhookFails = () => new Error('socket hang up');
    await unclear.check();
    assert.equal(unclear.post().length, 0);
});

test('staff see it on the server page: the channel where the permission is missing, by name', () => {
    const A = '100000000000000011';
    const bot = { has: () => true, role: () => null, botTop: 5, channel: (id) => ({ name: 'streams', has: (p) => p !== 'ManageWebhooks' || id !== A }) };
    const problems = findProblems([{ kind: 'channel', id: A, feature: 'Stream announcements in the streamer\'s name', perms: ['ManageWebhooks'] }, { kind: 'channel', id: '100000000000000012', feature: 'Stream announcements in the streamer\'s name', perms: ['ManageWebhooks'] }], bot);
    assert.deepEqual(problems.map((p) => p.key), [`channel:${A}:ManageWebhooks`]);
    assert.match(problems[0].text, /Manage Webhooks/);
});
