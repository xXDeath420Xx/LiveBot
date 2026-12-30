/*
 * A server's bot posts only in that server (LIVE-2, 29 December 2026). Every form that takes a channel is refused another server's
 * (dashboard/middleware/same-server.js), and the posters look again right before they post, for ids saved before that.
 */
import { world, stream, G1, G2, C1, C3, LIVE, ALICE } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { sameServer, foreignId } from '../dashboard/middleware/same-server.js';
import { resolveFeedTarget, isForeignChannel } from '../core/feed-target.js';

const two = [{ id: G1, channels: [C1], roles: [LIVE], members: [ALICE] }, { id: G2, channels: [C3], members: [] }];
const alice = [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username: 'alice', discord_user_id: ALICE }];

test('every form of the stream pages refuses a channel or role of another server', async () => {
    const w = await world({ guilds: two });
    const app = express(); app.use(express.json(), express.urlencoded({ extended: true }), (req, _res, next) => { req.user = { id: '300000000000000001' }; next(); });
    app.use(['/manage/:guildId', '/api/guilds/:guildId'], sameServer({ getBotManager: () => global.botManager }), (_q, r) => r.send('saved'));
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const send = async (method, path, body) => (await fetch(`http://127.0.0.1:${s.address().port}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    const forms = [
        ['POST', `/manage/${G1}/twitch-schedules/sync`, (c) => ({ streamerId: '1', channelId: c })],
        ['POST', `/api/guilds/${G1}/twitch-schedules/sync`, (c) => ({ streamerId: 1, channelId: c, customMessage: 'hi', mentionRoleId: null })],
        ['PATCH', `/api/guilds/${G1}/twitch-schedules/7`, (c) => ({ channelId: c })],
        ['POST', `/api/guilds/${G1}/streaming/subscriptions/bulk-update`, (c) => ({ subscriptionIds: [1, 2], announcement_channel_id: c })],
        ['POST', `/api/guilds/${G1}/streaming/resubscribe`, (c) => ({ streamerId: 1, channelId: c })],
        ['POST', `/api/guilds/${G1}/auto-track/configs`, (c) => ({ announcement_channel_id: c, role_id: null })],
        ['PATCH', `/api/guilds/${G1}/auto-track/configs/3`, (c) => ({ announcement_channel_id: c })],
        ['POST', `/api/guilds/${G1}/live-routing/rules`, (c) => ({ label: 'x', channel_id: c, source_channel_ids: [C1] })],
        ['PATCH', `/api/guilds/${G1}/live-routing/rules/2`, (c) => ({ channel_id: C1, source_channel_ids: [c] })],
        ['POST', `/manage/${G1}/add-team`, (c) => ({ teamName: 'x', announcementChannelId: c })],
        ['POST', `/manage/${G1}/update-team`, (c) => ({ teamId: 1, liveBoardChannelId: c })],
        ['PUT', `/api/guilds/${G1}/streaming/config`, (c) => ({ announcement_channel_id: c })],
        ['POST', `/api/guilds/${G1}/streaming/subscriptions`, (c) => ({ platform: 'twitch', username: 'x', announcement_channel_id: c })],
        ['POST', `/manage/${G1}/twitch-analytics/settings`, (c) => ({ alert_channel_id: c, enabled: 1 })],
        ['POST', `/manage/${G1}/twitch-analytics/alerts`, (c) => ({ alert_channel_id: C1, unfollow_channel_id: c })],
    ];
    for (const [method, path, body] of forms) {
        assert.equal(await send(method, path, body(C3)), 400, `${method} ${path} takes another server's channel`);
        assert.equal(await send(method, path, body(C1)), 200, `${method} ${path} refuses its own channel`);
    }
    s.close();
    // the alerts form takes the digits out of what it is sent, so it asks again with what it will save
    assert.ok(foreignId([C3], G1, global.botManager));
    assert.equal(w.main.guilds.cache.size, 2);
});

test('a go-live is not posted in another server, whatever id was saved; the live role and other servers are not affected', async () => {
    const w = await world({ guilds: two, streamers: alice, subscriptions: [
        { subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: C3, live_role_id: LIVE, ping_role_id: 'everyone', custom_message: '@everyone hello' },
        { subscription_id: 2, guild_id: G2, streamer_id: 1, announcement_channel_id: C3 }] });
    w.live.set('alice', stream());
    await w.cycle(3);
    assert.deepEqual(w.posts(C3).map((m) => m.content), [''], 'only the second server\'s own post, without the first one\'s text and ping');
    assert.deepEqual(w.posts(C1), []);
    assert.deepEqual(w.did('role+'), [['role+', ALICE, LIVE]]);
    assert.deepEqual(w.t.live_announcements.map((a) => a.guild_id), [G2], 'no slot is held for a post that will not be made');
});

test('the announcer checks by itself too', async () => {
    const w = await world({ guilds: two });
    const { updateAnnouncement } = await import('../utils/announcer.js');
    const live = { platform: 'twitch', username: 'alice', url: 'https://twitch.tv/alice', title: 't', game: 'g' };
    const context = { guild_id: G1, streamer_id: 1, username: 'alice' };
    assert.equal(await updateAnnouncement(w.main, context, live, null, {}, null, null, C3), null);
    assert.equal(await updateAnnouncement(w.main, { ...context, post_as_streamer: 1 }, live, null, {}, null, null, C3), null);
    assert.deepEqual(w.calls, []);
    assert.ok(await updateAnnouncement(w.main, context, live, null, {}, null, null, C1));
});

test('analytics alerts, digests and schedules go through the same question', async () => {
    const w = await world({ guilds: two });
    assert.match((await resolveFeedTarget(w.main, C3, { guildId: G1 })).problem, /belongs to another server/);
    assert.equal((await resolveFeedTarget(w.main, C1, { guildId: G1 })).channel.id, C1);
    assert.equal(isForeignChannel(null, G1), false);
    assert.equal(isForeignChannel({ guildId: G1 }, G1), false);

    // a schedule saved for another server's channel: nothing is written; in its own channel only the chosen role is pinged
    const { default: Schedules } = await import('../core/twitch-schedule-manager.js');
    const m = new Schedules(w.main);
    const written = [];
    m.writeScheduleMessage = async (o) => { written.push(o); return '1'; };
    m.buildScheduleImage = async () => null;
    m.getTwitchUserId = async () => '501';
    const { default: axios } = await import('axios');
    const start = new Date(Date.now() + 86400_000).toISOString();
    axios.get = async () => ({ data: { data: { segments: [{ id: 'a', start_time: start, end_time: start, title: 'Stream' }] } } });
    const sync = { id: 1, guild_id: G1, streamer_id: 1, username: 'alice', discord_channel_id: C3, schedule_source: 'twitch', custom_message: '@everyone look', mention_role_id: LIVE };
    await m.syncSchedule({ ...sync }, { skipCooldown: true });
    assert.deepEqual(written, []);
    await m.syncSchedule({ ...sync, discord_channel_id: C1 }, { skipCooldown: true });
    assert.deepEqual(written.map((o) => [o.channelId, o.allowedMentions]), [[C1, { parse: [], roles: [LIVE] }]]);
});

test('at the end of a stream, and in the clean-ups, a server only changes posts in its own channels', async () => {
    const w = await world({ guilds: two, streamers: alice, subscriptions: [{ subscription_id: 1, guild_id: G2, streamer_id: 1, announcement_channel_id: C3 }] });
    const theirs = w.post(w.channels.get(C3), { embeds: [{ author: { name: 'alice is LIVE on Twitch' } }] }, { id: w.main.user.id, bot: true }, null);
    const { deleteAnnouncement, editAnnouncementStreamEnded } = await import('../utils/announcer.js');
    w.calls.length = 0;
    // An old row of the first server that names it: for that server it is gone, so its record can go too.
    assert.equal(await deleteAnnouncement(w.main, G1, C3, theirs.id), true);
    assert.equal(await editAnnouncementStreamEnded(w.main, G1, C3, theirs.id, 'alice', 'twitch', null), true);
    assert.deepEqual(w.calls, []);
    // A server the bot is not in is a no from Discord, not a post that is gone; a bot that is still starting is neither.
    const why = [];
    assert.equal(await deleteAnnouncement(w.main, '100000000000000077', C3, theirs.id, (x) => why.push(x.refused)), false);
    assert.equal(await deleteAnnouncement({ ...w.main, guilds: { cache: new Map() }, isReady: () => false }, G2, C3, theirs.id, (x) => why.push(x.refused)), false);
    assert.deepEqual(why, [true, false]);
    assert.equal(await deleteAnnouncement(w.main, G2, C3, theirs.id), true, 'its own server');
    assert.deepEqual(w.calls.map(([what]) => what), ['delete']);
});

test('a webhook that is remembered for a channel is used by the server the channel is in, and by no other', async () => {
    const w = await world({ guilds: [{ ...two[0] }, { ...two[1], webhooks: [{ id: '100000000000000088', channelId: C3 }] }] });
    const { getWebhookClient, updateAnnouncement } = await import('../utils/announcer.js');
    assert.equal((await getWebhookClient(w.main, G2, C3))?.id, '100000000000000088', 'its own server: found, and remembered');
    assert.equal(await getWebhookClient(w.main, G1, C3), null);
    // The same when the bot does not have the channel in its memory, so that nothing tells whose it is before Discord is asked.
    w.main.channels.cache.delete(C3);
    w.calls.length = 0; w.hookTries.length = 0;
    const live = { platform: 'twitch', username: 'alice', url: 'https://twitch.tv/alice', title: 't', game: 'g' };
    assert.equal(await updateAnnouncement(w.main, { guild_id: G1, streamer_id: 1, username: 'alice', post_as_streamer: 1 }, live, null, {}, null, null, C3), null);
    assert.deepEqual([w.calls, w.hookTries], [[], []]);
});
