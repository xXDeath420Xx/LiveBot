import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeDefaultHandlers, DEFAULT_COMMANDS, DEFAULT_KEYS, renderReply, formatAge } from '../core/stream-bot/channel-basics/defaults.js';
import { builtinOn } from '../services/certifried-bot/command-registry.js';
import { _isOnCooldown, _setCooldowns } from '../services/certifried-bot/command-handler.js';
import { FORBIDDEN_SCOPES } from '../core/stream-bot/scopes.js';
import fs from 'node:fs';

/*
 * Wave A ready-made commands (core/stream-bot/channel-basics/defaults.js) with fakes: no chat, no Twitch, no database.
 *   output    every command's reply on Twitch and Kick, live and offline, the reply text a channel set, the {{variables}}
 *   editing   !title / !game with words change it only for mods and the streamer, through the streamer's own grant
 *   scopes    !followage asks /helix/channels/followers on the streamer's grant; a missing scope is said in chat, never silent
 *   on/off    the ready-made commands are off until the channel switches them on; the older built-ins stay on by default
 *   cooldown  each command's own cooldown per viewer, and the channel's global one
 */
const NOW = Date.parse('2026-11-23T12:00:00Z');
function harness({ live = true, follow = '2024-05-01T00:00:00Z', followErr = null, created = '2019-01-10T00:00:00Z', commands = ['!lurk', '!uptime'], url = null } = {}) {
    const sent = [];
    const calls = [];
    const deps = {
        now: () => NOW,
        streamInfo: async ({ platform, channelId }) => { calls.push(['info', platform, channelId]); return { live, title: 'Cosy farm day', category: 'Stardew Valley', startedAt: live ? new Date(NOW - 125 * 60_000).toISOString() : null }; },
        profileFor: async () => 7,
        setTitle: async (a) => { calls.push(['title', a]); return { title: a.text }; },
        setCategory: async (a) => { calls.push(['category', a]); return { name: 'Minecraft' }; },
        followedAt: async (a) => { calls.push(['follow', a]); if (followErr) throw followErr; return follow; },
        twitchUser: async (x) => (x === 'wren' || x === '555' ? { id: '555', login: 'wren', display_name: 'Wren', created_at: created } : x === '100' ? { id: '100', login: 'juniper', display_name: 'Juniper', created_at: created } : null),
        listCommands: async () => commands,
        pageUrl: async () => url,
    };
    const h = makeDefaultHandlers(deps);
    const ctx = (over = {}) => ({ platform: 'twitch', channelId: '900000001', channelName: 'maplehollow_tv', channel: { id: 31, channel_name: 'maplehollow_tv', command_prefix: '!' },
        userId: '100', username: 'Juniper', args: [], isBroadcaster: false, isMod: false, reply: (t) => sent.push(t), commandConfig: {}, ...over });
    return { h, sent, calls, ctx };
}

test('the set: seven commands, each with a description and a reply; only Twitch scopes the owner allows', () => {
    // Wave G added the fun defaults pack (8ball, emotes, lovemeter, vanish, winner; tests/wave-g-fun-defaults.test.js).
    assert.deepEqual([...DEFAULT_KEYS].sort(), ['8ball', 'accountage', 'commands', 'emotes', 'followage', 'game', 'lovemeter', 'lurk', 'redeems', 'title', 'uptime', 'vanish', 'winner']);
    for (const c of DEFAULT_COMMANDS) { assert.ok(c.reply && c.description, c.key); assert.ok(c.cooldown > 0); }
    const src = fs.readFileSync(new URL('../core/stream-bot/channel-basics/defaults.js', import.meta.url), 'utf8');
    for (const s of FORBIDDEN_SCOPES) assert.ok(!src.includes(`'${s}'`), `never ${s}`);
    assert.match(src, /channels\/followers/);
});

test('!uptime live and offline; a reply text the channel set wins', async () => {
    const { h, sent, ctx } = harness();
    await h.uptime(ctx());
    assert.equal(sent.pop(), 'maplehollow_tv has been live for 2h 05m.');
    await h.uptime(ctx({ commandConfig: { response: 'On air {{uptime}}, {{username}}' } }));
    assert.equal(sent.pop(), 'On air 2h 05m, Juniper');
    const off = harness({ live: false });
    await off.h.uptime(off.ctx());
    assert.equal(off.sent.pop(), 'maplehollow_tv is not live right now.');
    await off.h.uptime(off.ctx({ platform: 'kick' }));
    assert.equal(off.sent.pop(), 'maplehollow_tv is not live right now.');
});

test('!game and !title show; with words they change it only for mods and the streamer', async () => {
    const { h, sent, calls, ctx } = harness();
    await h.game(ctx());
    assert.equal(sent.pop(), 'maplehollow_tv is in Stardew Valley.');
    await h.title(ctx());
    assert.equal(sent.pop(), 'Title: Cosy farm day');
    await h.title(ctx({ args: ['new', 'title'] }));
    assert.equal(sent.pop(), 'Title: Cosy farm day', 'a viewer with words only sees it');
    assert.equal(calls.filter((c) => c[0] === 'title').length, 0);
    await h.title(ctx({ args: ['Building', 'a', 'castle'], isMod: true }));
    assert.equal(sent.pop(), 'Title changed to: Building a castle');
    assert.deepEqual(calls.find((c) => c[0] === 'title')[1], { platform: 'twitch', channelId: '900000001', profileId: 7, text: 'Building a castle' });
    await h.game(ctx({ args: ['minecraft'], isBroadcaster: true, platform: 'kick', channelId: '4242' }));
    assert.equal(sent.pop(), 'Category changed to Minecraft.');
});

test('a missing grant or scope is said in chat with what to do (never silent)', async () => {
    const err = Object.assign(new Error('x'), { code: 'missing_scope', missing: ['channel:manage:broadcast'] });
    const h2 = makeDefaultHandlers({ ...{ now: () => NOW, streamInfo: async () => null, profileFor: async () => 7, setTitle: async () => { throw err; }, setCategory: async () => { throw err; },
        followedAt: async () => { throw err; }, twitchUser: async () => null, listCommands: async () => [], pageUrl: async () => null } });
    const out = [];
    const c = (o) => ({ platform: 'twitch', channelId: '9', channelName: 'x', channel: {}, userId: '1', username: 'A', args: [], isMod: true, reply: (s) => out.push(s), commandConfig: {}, ...o });
    await h2.title(c({ args: ['hi'] }));
    assert.match(out.pop(), /reconnect Twitch on CertiFried \(Connections, Re-approve\)/);
    await h2.followage(c());
    assert.match(out.pop(), /!followage needs the streamer to reconnect Twitch/);
    await h2.uptime(c());
    assert.match(out.pop(), /could not read the stream/);
    const noProfile = makeDefaultHandlers({ now: () => NOW, streamInfo: async () => null, profileFor: async () => null, setTitle: async () => ({}), setCategory: async () => ({}),
        followedAt: async () => null, twitchUser: async () => null, listCommands: async () => [], pageUrl: async () => null });
    await noProfile.followage(c());
    assert.match(out.pop(), /connect Twitch for the stream bot/);
});

test('!followage uses the streamer\'s grant with broadcaster and viewer; named viewers; Kick says it cannot', async () => {
    const { h, sent, calls, ctx } = harness();
    await h.followage(ctx());
    assert.equal(sent.pop(), 'Juniper has followed maplehollow_tv for 2 years, 6 months.');
    assert.deepEqual(calls.find((c) => c[0] === 'follow')[1], { profileId: 7, userId: '100', channelId: '900000001' });
    await h.followage(ctx({ args: ['@Wren'] }));
    assert.match(sent.pop(), /^Wren has followed/);
    await h.followage(ctx({ args: ['nobody_here'] }));
    assert.equal(sent.pop(), 'There is no Twitch user called nobody_here.');
    const nf = harness({ follow: null });
    await nf.h.followage(nf.ctx());
    assert.equal(nf.sent.pop(), 'Juniper does not follow maplehollow_tv.');
    await h.followage(ctx({ platform: 'kick' }));
    assert.match(sent.pop(), /Kick does not share follow dates/);
});

test('!accountage, !lurk and !commands (with the public page link when it is on)', async () => {
    const { h, sent, ctx } = harness();
    await h.accountage(ctx());
    assert.equal(sent.pop(), 'Juniper made their account 7 years, 10 months ago.');
    await h.accountage(ctx({ platform: 'kick' }));
    assert.match(sent.pop(), /Kick does not share account creation dates/);
    await h.lurk(ctx());
    assert.equal(sent.pop(), 'Juniper is lurking. Enjoy the stream, and thanks for being here.');
    await h.commands(ctx());
    assert.equal(sent.pop(), 'Commands: !lurk, !uptime');
    const p = harness({ url: 'https://certifriedmultitool.com/stream/bot/page/AAAAAAAAAAAAAAAA', commands: Array.from({ length: 80 }, (_, i) => `!command_number_${i}`) });
    await p.h.commands(p.ctx());
    const line = p.sent.pop();
    assert.ok(line.length <= 500);
    assert.ok(line.endsWith('All of them: https://certifriedmultitool.com/stream/bot/page/AAAAAAAAAAAAAAAA'), 'the page link survives a long list');
});

test('renderReply and formatAge', () => {
    assert.equal(renderReply('{{username}} {{unknown}} {{TARGET}}', { username: 'A', target: 'B' }), 'A {{unknown}} B');
    assert.equal(formatAge(NOW - 3600_000, NOW), 'less than a day');
    assert.equal(formatAge(NOW - 40 * 86_400_000, NOW), '1 month, 10 days');
});

test('on/off: the ready-made commands need the channel to switch them on; older built-ins are on unless switched off', () => {
    assert.equal(builtinOn('uptime', undefined), false);
    assert.equal(builtinOn('uptime', { enabled: false }), false);
    assert.equal(builtinOn('uptime', { enabled: true }), true);
    assert.equal(builtinOn('so', undefined), true);
    assert.equal(builtinOn('so', { enabled: false }), false);
});

test('cooldowns: each ready-made command\'s own cooldown per viewer, and the channel\'s global cooldown', () => {
    const cd = DEFAULT_COMMANDS.find((c) => c.key === 'lurk').cooldown;
    const t0 = 1_000_000;
    _setCooldowns(31, 'lurk', 'u1', t0);
    assert.equal(_isOnCooldown(31, 'lurk', 'u1', cd, {}, t0 + (cd - 1) * 1000), true, 'still waiting');
    assert.equal(_isOnCooldown(31, 'lurk', 'u1', cd, {}, t0 + cd * 1000 + 1), false, 'over');
    assert.equal(_isOnCooldown(31, 'lurk', 'u2', cd, {}, t0 + 1000), false, 'per viewer');
    assert.equal(_isOnCooldown(31, 'uptime', 'u2', 10, { global: 5 }, t0 + 1000), true, 'the channel\'s global cooldown');
    assert.equal(_isOnCooldown(31, 'uptime', 'u2', 0, {}, t0 + 1000), false, 'a cooldown of 0 is off');
});
