/*
 * What the go-live check does when something keeps failing (29 December 2026): a post that Discord does not let us end or edit was tried
 * without end, with a line in the log each time; one error text with "rate limit" in it stopped a whole platform; and somebody who got a
 * role that leaves them out of live alerts in the middle of a stream kept the live role.
 */
import { world, stream, discordError, ALL_CLEANUPS, G1, C1, LIVE, ALICE, BOB, MAIN_BOT } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import logger from '../utils/logger.js';
import platformCache from '../utils/platformCache.js';

const lines = [];
logger.warn = (m) => { lines.push(m); }; logger.error = (m) => { lines.push(m); };
const about = (re) => lines.filter((m) => re.test(m)).length;
const OUT = '100000000000000029', HOOK = '100000000000000801';
let n = 0;
const minute = (w, times = 1, o = {}) => w.cycle(times, { setup: {}, ...o });
const newStream = (minutesAgo) => stream({ started_at: new Date(Date.now() - minutesAgo * 60_000).toISOString() });

/** Somebody whose posts are in the streamer's name, in a channel of its own. The webhook can be deleted: nobody can edit those posts then. */
async function server({ edit_on_end = 1, delete_on_end = 1 } = {}) {
    const username = `stuck${++n}`, channel = `1000000000000006${String(n).padStart(2, '0')}`;
    const g = { id: G1, channels: [channel], roles: [LIVE], members: [ALICE], webhooks: [{ id: HOOK, channelId: channel }] };
    const w = await world({ guilds: [g], guildRows: { [G1]: { use_webhook_persona: 1 } }, streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username, discord_user_id: ALICE }],
        subscriptions: [{ subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: channel, edit_on_end, delete_on_end }] });
    lines.length = 0;
    return { w, g, username, channel, posts: () => w.posts(channel).map((m) => m.embeds[0].author.name.replace(username, 'x')), record: () => w.t.live_announcements.length,
        hookGone: () => { g.webhooks.length = 0; g.noWebhooks = true; w.forgetWebhooks(); } };
}

test('a post that cannot be marked as ended any more is given up after half an hour, with one line in the log', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { w, username, posts, record, hookGone } = await server();
    w.live.set(username, newStream(60));
    await minute(w);
    hookGone();
    w.live.clear();
    await minute(w, 5 + 29);
    assert.deepEqual([record(), about(/could not be marked as ended/)], [1, 0], 'still tried, and quietly');
    await minute(w);
    assert.deepEqual([record(), about(/could not be marked as ended and stays as it is: the webhook it was sent with cannot be used any more/)], [0, 1]);
    // left alone from now on, by the big clean-ups too
    const tries = w.calls.length;
    lines.length = 0;
    for (let i = 0; i < 40; i++) await minute(w, 1, { setup: ALL_CLEANUPS });
    assert.deepEqual([w.calls.length, about(/could not be|Failed/), posts().length], [tries, 0, 1]);

    // and the next stream is announced, after the usual ten minutes because the old post still says live
    w.live.set(username, newStream(0));
    await minute(w);
    assert.equal(posts().length, 1);
    t.mock.timers.tick(11 * 60_000);
    await minute(w, 2);
    assert.deepEqual(posts(), ['x is LIVE on Twitch!', 'x is LIVE on Twitch!']);
});

test('a new stream does not wait for the post of the last one, the same stream is not posted twice', async () => {
    const { w, username, posts, hookGone, g, channel } = await server();
    w.live.set(username, newStream(60));
    await minute(w);
    hookGone();
    w.live.clear();
    await minute(w, 10);
    // the same stream after all (Twitch did not show it for a while)
    w.live.set(username, { ...stream(), started_at: w.t.stream_uptime[0].stream_start });
    await minute(w, 2);
    assert.equal(posts().length, 1);
    w.live.clear();
    await minute(w, 10);
    // a new one, and the webhook is back
    g.noWebhooks = false; g.webhooks.push({ id: '100000000000000802', channelId: channel }); w.forgetWebhooks();
    w.live.set(username, newStream(0));
    await minute(w, 3);
    assert.equal(posts().filter((p) => p === 'x is LIVE on Twitch!').length, 2, 'the old one, which nobody can edit, and one new');
    assert.equal(w.t.live_announcements.length, 1);
});

test('Discord being away is no reason to give up a post', async () => {
    const { w, username, posts, record } = await server();
    w.live.set(username, newStream(60));
    await minute(w);
    w.live.clear();
    w.webhookFails = () => discordError(0, 'Service Unavailable', 503);
    await minute(w, 5 + 60);
    assert.equal(record(), 1, 'an hour later it is still tried');
    w.webhookFails = null;
    await minute(w);
    assert.deepEqual([record(), posts()], [0, ['x was LIVE on Twitch']]);
});

test('a removed streamer\'s post that cannot be deleted right now is tried again', async () => {
    const { w, username, channel, posts, record } = await server();
    w.live.set(username, newStream(60));
    await minute(w);
    const post = w.posts(channel)[0], really = post.delete;
    let no = true;
    post.delete = async () => { if (no) throw discordError(0, 'Internal Server Error', 500); return really(); };
    w.t.subscriptions[0].paused = 1;
    await minute(w, 3);
    assert.deepEqual([posts().length, record()], [1, 1]);
    no = false;
    await minute(w);
    assert.deepEqual([posts().length, record()], [0, 0]);
});

test('a live post that Discord refuses to edit three times is left alone until the stream ends', async () => {
    const { w, username } = await server();
    const s = newStream(60);
    w.live.set(username, s);
    await minute(w);
    w.webhookFails = () => discordError(50013, 'Missing Permissions', 403);
    w.hookTries.length = 0;
    for (let i = 0; i < 6; i++) { w.live.set(username, { ...s, title: `Title ${i}` }); await minute(w, 1, { redraw: true }); }
    assert.equal(w.hookTries.length, 3);
    assert.deepEqual([about(/cannot be edited any more/), about(/Failed to edit/)], [1, 0]);
    assert.equal(w.t.live_announcements[0].last_title, 'Title 5', 'the team board still has the current title');
    // away is not a no
    const b = await server();
    b.w.live.set(b.username, s);
    await minute(b.w);
    b.w.webhookFails = () => new Error('socket hang up');
    b.w.hookTries.length = 0;
    for (let i = 0; i < 5; i++) { b.w.live.set(b.username, { ...s, title: `Title ${i}` }); await minute(b.w, 1, { redraw: true }); }
    assert.equal(b.w.hookTries.length, 5);
});

test('an error that mentions a rate limit concerns the one streamer, not the platform', async () => {
    const w = await world({
        guildRows: { [G1]: { stream_ignored_roles: `["${OUT}"]` } },
        streamers: [1, 2].map((id) => ({ streamer_id: id, platform: 'twitch', platform_user_id: String(500 + id), username: `lim${id}`, discord_user_id: id === 1 ? ALICE : BOB })),
        subscriptions: [1, 2].map((id) => ({ subscription_id: id, guild_id: G1, streamer_id: id, announcement_channel_id: C1 })),
    });
    const { cache } = w.member(G1, ALICE).roles;
    w.member(G1, ALICE).roles.cache = { some() { throw new Error('You are being rate limited, rate limit reached'); } };
    w.live.set('lim1', stream()); w.live.set('lim2', stream());
    await w.cycle();
    assert.deepEqual(w.posts(C1).map((m) => m.embeds[0].author.name), ['lim2 is LIVE on Twitch!']);
    w.member(G1, ALICE).roles.cache = cache;
    await w.cycle();
    assert.equal(w.posts(C1).length, 2, 'and the first one is tried again a minute later');
});

test('only the platform\'s own "too many requests" pauses it', async () => {
    const real = platformCache.get;
    try {
        for (const [error, asked] of [[new Error('rate limit exceeded'), 2], [Object.assign(new Error('Request failed with status code 429'), { response: { status: 429 } }), 1], [Object.assign(new Error('no'), { status: 429 }), 1]]) {
            const w = await world({
                streamers: [1, 2].map((id) => ({ streamer_id: id, platform: 'youtube', platform_user_id: `yt${id}`, username: `yt${id}` })),
                subscriptions: [1, 2].map((id) => ({ subscription_id: id, guild_id: G1, streamer_id: id, announcement_channel_id: C1 })),
            });
            let n = 0;
            platformCache.get = async () => { n++; throw error; };
            await w.cycle();
            assert.equal(n, asked, error.message);
        }
    } finally { platformCache.get = real; }
});

test('somebody who gets a role that leaves them out loses the live role at the next check, if the bot gave it', async () => {
    const w = await world({ guildRows: { [G1]: { stream_ignored_roles: `["${OUT}"]` } }, streamers: [1, 2].map((id) => ({ streamer_id: id, platform: 'twitch', platform_user_id: String(500 + id), username: `out${id}`, discord_user_id: id === 1 ? ALICE : BOB })),
        subscriptions: [1, 2].map((id) => ({ subscription_id: id, guild_id: G1, streamer_id: id, announcement_channel_id: C1, live_role_id: LIVE })) });
    const has = (id) => w.member(G1, id).roles.cache.has(LIVE);
    w.live.set('out1', stream());
    await w.cycle(2);
    assert.equal(has(ALICE), true);
    w.member(G1, ALICE).roles.cache.set(OUT, { id: OUT });
    // Bob has both roles from staff and never got the live role from the bot
    w.member(G1, BOB).roles.cache.set(OUT, { id: OUT }); w.member(G1, BOB).roles.cache.set(LIVE, { id: LIVE });
    w.live.set('out2', stream());
    await w.cycle();
    assert.deepEqual([has(ALICE), has(BOB)], [false, true]);
    assert.deepEqual(w.t.live_role_grants, []);
    await w.cycle(8);
    assert.deepEqual(w.did('role-'), [['role-', ALICE, LIVE]]);
    assert.deepEqual(w.unknownSql, []);
});
