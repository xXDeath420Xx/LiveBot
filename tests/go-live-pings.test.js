/*
 * "Tell me next time" under go-live posts (core/go-live-pings.js): only the people who chose a streamer and can see the channel are
 * mentioned, in the ping message before the post, never when the server has it switched off, and never by a direct message.
 */
import { world, stream, discordError, G1, LIVE, PING, ALICE, BOB, MALLORY } from './fixtures/live-posts.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { choicesOf, forgetTellMe, forgetUnfollowed, pingMessages, setTellMeSwitch, tellMeSwitch, toggleTellMe, _resetForTest } from '../core/go-live-pings.js';
import { handleTellMeButton, tellMeAnswer } from '../interactions/buttons/golive_tell.js';
import { goLiveText } from '../commands/tools/privacy.js';

const HOOK = '100000000000000801', GONE = '100000000000000039';
let n = 0;

/** One streamer in a channel of its own. `chose`: who pressed the button before. */
async function server({ on = 1, chose = [], members = [ALICE, BOB, MALLORY], sub = {}, persona = 0, guild = {} } = {}) {
    const channel = `1000000000000007${String(++n).padStart(2, '0')}`, username = `tell${n}`;
    const g = { id: G1, channels: [channel], roles: [LIVE, PING], members, webhooks: [{ id: HOOK, channelId: channel }], ...guild(channel) };
    const w = await world({ guilds: [g], guildRows: { [G1]: { go_live_tell_me: on, use_webhook_persona: persona } }, tellMe: chose.map((id) => [G1, 1, id]),
        streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username, discord_user_id: null }],
        subscriptions: [{ subscription_id: 1, guild_id: G1, streamer_id: 1, announcement_channel_id: channel, ...sub }] });
    const all = () => w.posts(channel), isPing = (m) => !m.embeds.length;
    return { w, g, channel, username, pings: () => all().filter(isPing), post: () => all().find((m) => !isPing(m)),
        goLive: () => w.live.set(username, stream()), button: () => (all().find((m) => !isPing(m))?.components || []).flatMap((r) => (r.toJSON ? r.toJSON() : r).components).map((b) => [b.custom_id, b.label]) };
}
const plain = (o = {}) => server({ guild: () => ({}), ...o });

test('off, as in every server at first: no button and nobody named, whoever chose something before', async () => {
    const s = await plain({ on: 0, chose: [BOB], sub: { ping_role_id: PING } });
    s.goLive();
    await s.w.cycle();
    assert.deepEqual([s.button(), s.pings().map((m) => m.content)], [[], [`<@&${PING}>`]]);
    assert.deepEqual(s.w.did('who'), [], 'Discord is not asked for anybody');
    assert.deepEqual(s.w.unknownSql, []);
});

test('only who chose the streamer, is still in the server and can see the channel is mentioned, next to the role', async () => {
    const s = await server({ chose: [BOB, MALLORY, GONE], sub: { ping_role_id: PING }, guild: (c) => ({ hidden: { [c]: [MALLORY] } }) });
    s.goLive();
    await s.w.cycle(3);
    assert.deepEqual(s.button(), [['golive_tell:1', 'Tell me next time']]);
    const [ping, ...more] = s.pings();
    assert.deepEqual([ping.content, ping.allowedMentions, more], [`<@&${PING}> <@${BOB}>`, { parse: [], roles: [PING], users: [BOB] }, []]);
    assert.ok(!s.post().content.includes('<@'), 'the post itself mentions nobody');
    assert.deepEqual(s.w.t.go_live_pings.map((x) => x.user_id), [BOB, MALLORY], 'somebody who left is forgotten; who cannot see the channel now may later');

    s.w.live.clear();
    await s.w.cycle(6);
    assert.deepEqual([s.pings(), s.w.t.live_announcements], [[], []], 'the mention goes with the post');
});

test('many people: as many messages as Discord needs, everybody once, and all of them go with the post', async () => {
    const many = Array.from({ length: 250 }, (_, i) => `1000000000000100${String(i).padStart(2, '0')}`.padEnd(18, '0').slice(0, 15) + String(i).padStart(3, '0'));
    const s = await plain({ chose: many, members: many });
    s.goLive();
    await s.w.cycle();
    const pings = s.pings();
    assert.ok(pings.length > 2 && pings.every((m) => m.content.length <= 2000 && m.allowedMentions.users.length <= 100 && !m.allowedMentions.parse.length));
    assert.deepEqual(pings.flatMap((m) => m.allowedMentions.users), many);
    assert.deepEqual(pings.flatMap((m) => m.content.match(/\d+/g)), many);
    assert.deepEqual(s.w.did('who').map((c) => c[2]), [100, 100, 50]);
    s.w.live.clear();
    await s.w.cycle(6);
    assert.deepEqual(s.pings(), []);
});

test('Discord does not say who is there: those the bot knows are mentioned, nobody is forgotten, the post goes out', async () => {
    const s = await server({ chose: [ALICE, BOB], guild: () => ({ known: [BOB], silent: true }) });
    s.goLive();
    await s.w.cycle();
    assert.deepEqual([s.pings().map((m) => m.content), !!s.post(), s.w.t.go_live_pings.length], [[`<@${BOB}>`], true, 2]);
});

test('switched on or off during a stream: the button comes and goes with the next redraw, and nobody is pinged for it', async () => {
    const s = await plain({ on: 0, chose: [BOB] });
    s.goLive();
    await s.w.cycle();
    s.w.t.guilds[0].go_live_tell_me = 1; _resetForTest();
    await s.w.cycle(1, { redraw: true });
    assert.deepEqual([s.button().length, s.pings()], [1, []]);
    s.w.t.guilds[0].go_live_tell_me = 0; _resetForTest();
    await s.w.cycle(1, { redraw: true });
    assert.deepEqual([s.button(), s.pings()], [[], []]);
});

test('a post that says the stream has ended keeps the button: that is where people decide', async () => {
    const s = await plain({ sub: { edit_on_end: 1 } });
    s.goLive();
    await s.w.cycle();
    s.w.live.clear();
    await s.w.cycle(6);
    assert.deepEqual([s.post().embeds[0].title, s.button().length], ['Stream has ended', 1]);
});

test('a post in the streamer\'s name has the button too; the webhook a server typed in itself cannot have one', async () => {
    const s = await plain({ persona: 1, chose: [BOB] });
    s.goLive();
    await s.w.cycle();
    assert.deepEqual([s.post().webhookId, s.button().length, s.pings().map((m) => m.content)], [HOOK, 1, [`<@${BOB}>`]]);

    const own = await plain({ persona: 1, chose: [BOB] });
    const { execute } = pool;
    pool.execute = async (sql, p) => (/FROM channel_settings/.test(sql) ? [[{ webhook_url: `https://discord.com/api/webhooks/${HOOK}/${'t'.repeat(68)}` }]] : execute(sql, p));
    own.goLive();
    await own.w.cycle();
    assert.deepEqual([own.post().webhookId, own.button(), own.pings().length], [HOOK, [], 1]);
});

test('one mention for one stream: not again in a second channel, nor when a deleted post is made anew', async () => {
    const [A, B] = ['100000000000000780', '100000000000000781'];
    const w = await world({ guilds: [{ id: G1, channels: [A, B], roles: [LIVE], members: [ALICE, BOB, MALLORY], hidden: { [A]: [MALLORY] } }], guildRows: { [G1]: { go_live_tell_me: 1 } }, tellMe: [BOB, MALLORY].map((id) => [G1, 1, id]),
        streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username: 'twice', discord_user_id: null }],
        subscriptions: [A, B].map((c, i) => ({ subscription_id: i + 1, guild_id: G1, streamer_id: 1, announcement_channel_id: c })) });
    const named = (c) => w.posts(c).filter((m) => !m.embeds.length).map((m) => m.content);
    w.live.set('twice', stream());
    await w.cycle();
    assert.deepEqual([named(A), named(B)], [[`<@${BOB}>`], [`<@${MALLORY}>`]], 'who can see only the second channel is told there');

    const post = w.posts(A).find((m) => m.embeds.length);
    w.channels.get(A).store.delete(post.id);
    w.live.set('twice', { ...w.live.get('twice'), title: 'Another game' });
    await w.cycle(1, { redraw: true });
    assert.ok(w.posts(A).some((m) => m.embeds.length), 'posted again');
    assert.deepEqual(named(A), [`<@${BOB}>`]);

    w.live.set('twice', { ...stream(), started_at: new Date(Date.now() + 5000).toISOString() });
    for (const c of [A, B]) w.channels.get(c).store.clear();
    w.t.live_announcements.length = 0; w.sm.getLiveAnnouncements().clear();
    await w.cycle();
    assert.deepEqual([named(A), named(B)], [[`<@${BOB}>`], [`<@${MALLORY}>`]], 'the next stream is told again');
});

test('a mention that could not be sent is made in the next channel', async () => {
    const [A, B] = ['100000000000000782', '100000000000000783'];
    const w = await world({ guilds: [{ id: G1, channels: [A, B], roles: [LIVE], members: [BOB] }], guildRows: { [G1]: { go_live_tell_me: 1 } }, tellMe: [[G1, 1, BOB]],
        streamers: [{ streamer_id: 1, platform: 'twitch', platform_user_id: '501', username: 'mute', discord_user_id: null }],
        subscriptions: [A, B].map((c, i) => ({ subscription_id: i + 1, guild_id: G1, streamer_id: 1, announcement_channel_id: c })) });
    const { send } = w.channels.get(A);
    w.channels.get(A).send = async (o) => { if (!o.embeds) throw discordError(50013, 'Missing Permissions', 403); return send(o); };
    w.live.set('mute', stream());
    await w.cycle();
    assert.deepEqual(w.posts(B).filter((m) => !m.embeds.length).map((m) => m.content), [`<@${BOB}>`]);
    assert.equal(w.posts(A).length, 1, 'the post is there without it');
});

test('a mention for everyone stays what it was, and the members come after it', () => {
    assert.deepEqual(pingMessages({ mention: '@everyone' }), [{ content: '@everyone', allowedMentions: { parse: ['everyone'], roles: [], users: [] } }]);
    assert.deepEqual(pingMessages({ mention: '@everyone', people: [BOB, BOB] }), [{ content: `@everyone <@${BOB}>`, allowedMentions: { parse: ['everyone'], roles: [], users: [BOB] } }]);
    assert.deepEqual([pingMessages({}), pingMessages({ mention: null, people: [] })], [[], []]);
    const short = Array.from({ length: 250 }, (_, i) => String(1000 + i));
    assert.deepEqual(pingMessages({ people: short }).map((m) => m.allowedMentions.users.length), [100, 100, 50], 'Discord notifies at most 100 people per message');
});

// ── the button, the lists, the switch ───────────────────────────────────────────────────────────

const OTHER = '100000000000000002';
function database({ on = 1, removed = false } = {}) {
    const db = miniDb({
        guilds: [{ guild_id: G1, guild_name: 'Chess club', go_live_tell_me: on }, { guild_id: OTHER, guild_name: 'Book club', go_live_tell_me: 0 }],
        streamers: [{ streamer_id: 7, username: 'big_bad_wolf', platform: 'twitch' }, { streamer_id: 8, username: 'zoe', platform: 'kick' }],
        subscriptions: [{ subscription_id: 1, guild_id: G1, streamer_id: 7, departed_reason: removed ? 'manual' : null }],
        go_live_pings: [],
    }, { keys: { go_live_pings: ['guild_id', 'streamer_id', 'user_id'], guilds: ['guild_id'] } });
    pool.execute = db.execute; pool.query = db.query;
    _resetForTest();
    return db;
}
const press = async (streamerId = 7, userId = BOB) => {
    const said = [];
    await handleTellMeButton({ guildId: G1, customId: `golive_tell:${streamerId}`, user: { id: userId }, reply: async (o) => { said.push(o); } });
    assert.ok(said.length === 1 && said[0].flags === 64, 'one answer, and only for this member');
    return said[0].content;
};

test('the button chooses and takes back, for this member in this server, and says which', async () => {
    const db = database();
    assert.match(await press(), /^You will be mentioned in this server when \*\*big\\_bad\\_wolf\*\* goes live again\. .*\/settings#go-live-mentions>$/);
    await press(7, ALICE);
    assert.deepEqual(db.tables.go_live_pings.map((r) => [r.guild_id, Number(r.streamer_id), r.user_id]), [[G1, 7, BOB], [G1, 7, ALICE]]);
    assert.equal(await press(), 'You will not be mentioned for **big\\_bad\\_wolf** any more.');
    assert.deepEqual(db.tables.go_live_pings.map((r) => r.user_id), [ALICE]);
});

test('on an old post: a server that switched it off or no longer follows the streamer says so, and taking back still works', async () => {
    const off = database({ on: 0 });
    assert.equal(await press(), 'This server has switched these mentions off.');
    off.tables.go_live_pings.push({ guild_id: G1, streamer_id: 7, user_id: BOB });
    assert.match(await press(), /not be mentioned for/);
    database({ removed: true });
    assert.equal(await press(), 'This server does not follow **big\\_bad\\_wolf** any more.');
    assert.equal(await press(999), 'This server does not follow **this streamer** any more.');
    assert.equal(tellMeAnswer({ problem: 'off' }), 'This server has switched these mentions off.');
});

test('a member\'s own list, taking one back, leaving a server, and streamers a server gave up', async () => {
    const db = database();
    const row = (guild_id, streamer_id, user_id) => ({ guild_id, streamer_id, user_id });
    db.tables.go_live_pings.push(row(G1, 7, BOB), row(OTHER, 8, BOB), row(OTHER, 7, BOB), row(OTHER, 8, ALICE));
    assert.deepEqual((await choicesOf(BOB)).map((c) => [c.guildName, c.name, c.platform, c.on]).sort(), [['Book club', 'big_bad_wolf', 'Twitch', false], ['Book club', 'zoe', 'Kick', false], ['Chess club', 'big_bad_wolf', 'Twitch', true]]);
    await forgetTellMe({ userId: BOB, guildId: OTHER, streamerId: '7' });
    assert.equal(db.tables.go_live_pings.length, 3);
    await forgetTellMe({ userId: BOB, guildId: OTHER });
    assert.deepEqual(db.tables.go_live_pings.map((r) => [r.guild_id, r.user_id]), [[G1, BOB], [OTHER, ALICE]]);
    assert.equal(await forgetUnfollowed(), 1, 'the other server does not have streamer 8');
    assert.deepEqual(db.tables.go_live_pings.map((r) => [r.guild_id, r.user_id]), [[G1, BOB]]);
});

test('the switch is kept for the server and known at once', async () => {
    const db = database({ on: 0 });
    assert.equal(await tellMeSwitch(G1), false);
    await setTellMeSwitch(G1, true);
    assert.deepEqual([await tellMeSwitch(G1), db.tables.guilds.find((g) => g.guild_id === G1).go_live_tell_me], [true, 1]);
    await setTellMeSwitch(G1, false);
    assert.equal(await tellMeSwitch(G1), false);
});

test('before the migration everything is as it was', async () => {
    const no = (code) => async () => { throw Object.assign(new Error('not there'), { code }); };
    pool.execute = no('ER_BAD_FIELD_ERROR'); _resetForTest();
    assert.equal(await tellMeSwitch(G1), null, 'null: the page leaves the row out');
    pool.execute = no('ER_NO_SUCH_TABLE');
    assert.deepEqual([await choicesOf(BOB), await forgetTellMe({ userId: BOB, guildId: G1 }), await forgetUnfollowed()], [[], 0, 0]);

    const s = await plain({ chose: [BOB], sub: { ping_role_id: PING } });
    const { execute } = pool;
    pool.execute = async (sql, p) => (/go_live/.test(sql) ? no('ER_BAD_FIELD_ERROR')() : execute(sql, p));
    s.goLive();
    await s.w.cycle();
    assert.deepEqual([s.button(), s.pings().map((m) => m.content)], [[], [`<@&${PING}>`]]);
});

test('/privacy status names the streamers, as many as fit in a field', () => {
    const c = { name: 'big_bad_wolf', platform: 'Twitch', guildName: 'Chess *club*' };
    assert.match(goLiveText([c]), /^big\\_bad\\_wolf \(Twitch\) in Chess \\\*club\\\*\nTake one back /);
    const long = goLiveText(Array.from({ length: 200 }, () => ({ ...c, guildName: 'x'.repeat(100) })));
    assert.ok(long.length <= 1024);
    assert.match(long, /\nand 19\d more\nTake one back/);
});
