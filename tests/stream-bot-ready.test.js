/* "Ready to go live?" (core/stream-bot/ready.js): the first steps for someone new, the check before a stream, and nothing claimed that is not known. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readyList, readyFacts } from '../core/stream-bot/ready.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { chatBotTables } from './fixtures/chat-bot-tables.js';

const by = (r) => Object.fromEntries(r.items.map((i) => [i.key, i]));
const twitch = (ok = true) => ({ platform: 'twitch', name: 'owl', ok, platformUserId: '1' });

test('someone new: connect a channel first, then what a stream needs; restreaming is not pushed', () => {
    const r = readyList({ channels: [], overlays: [], destinations: [], announcedIn: 0, commands: null });
    assert.equal(r.setup, true); assert.equal(r.ready, false);
    assert.deepEqual(r.items.map((i) => [i.key, i.state]), [['channel', 'todo'], ['overlays', 'todo']]);
    assert.equal(r.items[0].href, '/stream/bot/connections');
});

test('everything in place is ready; one thing that is not makes it not ready', () => {
    const all = { channels: [twitch(), { platform: 'kick', name: 'owl', ok: true }], overlays: [{ online: 0 }, { online: 1 }], destinations: [{ name: 'YouTube', ready: true }], announcedIn: 2, commands: 7 };
    const r = readyList(all);
    assert.equal(r.ready, true); assert.equal(by(r).channel.text, 'The bot is connected to Twitch and Kick'); assert.equal(by(r).announce.text, '2 Discord servers post when you go live');
    assert.ok(r.items.every((i) => i.action === null), 'nothing to do, no buttons');
    assert.equal(readyList({ ...all, announcedIn: 1 }).items.at(-1).text, '1 Discord server posts when you go live');
    for (const broken of [{ channels: [twitch(), { platform: 'kick', name: 'owl', ok: false }] }, { overlays: [{ online: 0, lastSeenAt: '2026-12-25T20:00:00Z' }] }, { destinations: [{ name: 'YouTube', ready: true }, { name: 'Trovo', ready: false }] }, { announcedIn: 0 }, { commands: 0 }]) {
        assert.equal(readyList({ ...all, ...broken }).ready, false, JSON.stringify(broken));
    }
    assert.equal(by(readyList({ ...all, channels: [twitch(), { platform: 'kick', name: 'owl', ok: false }] })).channel.text, 'The bot is not connected to owl on Kick');
    assert.equal(by(readyList({ ...all, destinations: [{ name: 'Trovo', ready: false }, { name: 'X', ready: false }] })).restream.text, 'Trovo and X have no stream key');
    assert.deepEqual(by(readyList({ ...all, overlays: [{ online: 0, lastSeenAt: '2026-12-25T20:00:00Z' }] })).overlays.note, { seen: '2026-12-25T20:00:00.000Z' });
});

test('what could not be read is left out, not guessed', async () => {
    const r = readyList({ channels: [twitch(null)], overlays: null, announcedIn: null, commands: null });
    assert.deepEqual(r.items, []); assert.equal(r.ready, false);
    const facts = await readyFacts({ db: { query: async () => { throw new Error('down'); } }, userId: '1', channels: [twitch()], overlays: null });
    assert.deepEqual([facts.announcedIn, facts.commands, facts.destinations], [null, null, []]);
});

/** The tables the checklist reads: destinations, the servers that announce, and a channel the chat bot serves. */
function tables(chat) {
    const bot = chatBotTables(chat);
    const asked = [];
    return { asked, query: async (sql, p = []) => {
        asked.push([/FROM (\w+)/.exec(sql)[1], ...p]);
        if (/stream_destinations/.test(sql)) return [[{ name: 'A', resolution: 'static', has_key: 0 }, { name: 'B', resolution: 'dynamic', has_key: 0 }]];
        if (/subscriptions/.test(sql)) return [[{ guild_id: '5' }, { guild_id: '6' }]];
        return bot.query(sql, p);
    } };
}

test('facts: each channel asked for by platform and id; servers counted once; YouTube has no chat commands here', async () => {
    const db = tables({ channel: { channel_id: '1' }, custom: [{ command_name: 'discord' }, { command_name: 'merch' }, { command_name: 'old', is_enabled: 0 }] });
    const f = await readyFacts({ db, userId: '42', channels: [twitch(), { platform: 'youtube', name: 'owl', ok: true, platformUserId: 'UC1' }], overlays: [] });
    assert.deepEqual([f.announcedIn, f.commands, f.commandsOff], [2, 2, []]); assert.deepEqual(f.destinations, [{ name: 'A', ready: false }, { name: 'B', ready: true }]);
    assert.deepEqual(db.asked.slice(0, 4), [['stream_destinations', '42'], ['streamers', 'twitch', '1'], ['streamers', 'youtube', 'UC1'], ['tokes_channels', 'twitch', '1']]);
    assert.equal((await readyFacts({ db, userId: '42', channels: [], overlays: [] })).commands, null);
});

test('chat commands: the ready-made ones and a game count, the two that always answer do not, and a channel with the switch off says so', async () => {
    const item = async (chat, channels = [twitch()]) => by(readyList(await readyFacts({ db: tables({ ...chat, channel: { channel_id: '1', ...chat.channel } }), userId: '42', channels, overlays: null }))).commands;
    assert.deepEqual([(await item({})).state, (await item({})).text], ['todo', 'Choose some chat commands'], '!so and !source answer by themselves: nothing was chosen');
    assert.equal((await item({ overrides: [{ command_key: 'uptime' }] })).text, '1 chat command switched on');
    assert.equal((await item({ overrides: [{ command_key: 'uptime' }, { command_key: 'winner' }], custom: [{ command_name: 'discord' }] })).text, '3 chat commands switched on');
    assert.equal((await item({ channel: { features_enabled: '{"commands":true,"spark":true}' } })).text, '2 chat commands switched on', '!spark and its help');
    const off = await item({ channel: { features_enabled: '{"commands":false}' }, overrides: [{ command_key: 'uptime' }] });
    assert.deepEqual([off.state, off.text, off.action], ['warn', 'Chat commands are switched off on Twitch', 'Switch on']);
    const both = by(readyList({ channels: [twitch()], commands: 3, commandsOff: ['kick'] })).commands;
    assert.deepEqual([both.state, both.note], ['ok', 'On Kick chat commands are switched off.']);
});

test('the section on the page', () => {
    const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dashboard/views');
    const page = (ready) => createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'stream-bot/_ready.ejs'), { ready });
    const fresh = page(readyList({ channels: [], overlays: [] }));
    assert.match(fresh, /Set up your stream bot/); assert.match(fresh, /href="\/stream\/bot\/connections"[^>]*>Connect</);
    const bad = page(readyList({ channels: [{ platform: 'kick', name: '<b>x</b>', ok: false }], overlays: [{ online: 0, lastSeenAt: '2026-12-25T20:00:00Z' }] }));
    assert.match(bad, /Ready to go live\?/); assert.doesNotMatch(bad, /<b>x/); assert.match(bad, /Last open <time datetime="2026-12-25T20:00:00\.000Z" data-cf-time>25 Dec(?: 2026)?, 20:00 UTC</);
    assert.match(page(readyList({ channels: [twitch()], overlays: [{ online: 1 }] })), /Ready to go live</);
    assert.equal(page(readyList({ channels: [twitch(null)] })).trim(), '', 'nothing known, nothing shown');
});
