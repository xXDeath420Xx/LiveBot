/*
 * One word in chat, two features that answer it (core/stream-bot/chat-words.js): the pages say so when a command, an automation or
 * text to speech is saved or switched on.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import pool from '../utils/db.js';
import { chatBotTables } from './fixtures/chat-bot-tables.js';
import { studioPage } from './fixtures/studio-page.js';
import { alsoAnswers } from '../core/stream-bot/chat-words.js';
import { ttsPlusWithDefaults } from '../core/stream-bot/tts/settings.js';
import { invalidateChannelCache } from '../services/certifried-bot/command-registry.js';
import { createWaveHRouter } from '../dashboard/routes/studio-web-wave-h.js';
import { createBasicsRouter } from '../dashboard/routes/studio-web-basics.js';
import { mountChannelCommandRoutes } from '../dashboard/routes/channel-bot-commands.js';

const chat = (id, name, mode, text, extra = {}) => ({ id, name, enabled: true, trigger_type: 'chat', trigger_config: { match: { mode, text, caseSensitive: false }, ...extra } });
const SONGS = chat(1, 'Song requests: !addSong', 'regex', '^!(?:addSong|add|saveSong)(?:\\s|$)');
const LINEUP = chat(2, 'Games: !add', 'command', '!add');

/** A profile with one Twitch channel; what the stream bot store and the chat bot's tables answer. */
function world({ automations = [], custom = [], overrides = [], channel = {}, ttsPlus = undefined } = {}) {
    const tables = chatBotTables({ channel, custom, overrides });
    const db = { query: async (sql, p) => (/FROM stream_bot_channels c\s+JOIN tokes_channels/.test(sql) ? [tables.channels.map((c) => ({ ...c }))] : tables.query(sql, p)) };
    db.execute = db.query;
    pool.query = pool.execute = db.query;
    invalidateChannelCache(31);
    const profile = { id: 7, settings: ttsPlus ? { ttsPlus } : {} };
    const store = { enabledAutomationsFor: async (p, type) => automations.filter((a) => a.enabled && a.trigger_type === type), ensureProfile: async () => profile, getProfile: async () => profile, getProfileByOwner: async () => profile,
        listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }], getTwitchGrant: async () => null };
    return { db, store, profile, tables, ask: (mine) => alsoAnswers({ db, store, profile }, mine) };
}

test('an automation: the other automations, commands and text to speech that answer its word', async () => {
    const w = world({ automations: [SONGS, LINEUP, { ...chat(3, 'Off', 'command', 'add'), enabled: false }], custom: [{ command_name: 'add' }, { command_name: 'hug' }], overrides: [{ command_key: 'uptime', custom_aliases: '["up"]' }] });
    assert.deepEqual(await w.ask({ automation: LINEUP }), ['!add is also answered by the automation "Song requests: !addSong".', '!add is also answered by your command !add on Twitch.']);
    assert.deepEqual(await w.ask({ automation: SONGS }), ['!add is also answered by the automation "Games: !add".', '!add is also answered by your command !add on Twitch.'], 'a pattern\'s words are tried one by one');
    assert.deepEqual(await w.ask({ automation: chat(9, 'x', 'command', 'up') }), ['!up is also answered by the ready-made command !uptime on Twitch.'], 'another name of a command');
    assert.deepEqual(await w.ask({ automation: chat(9, 'x', 'starts', '!hu') }), ['!hug is also answered by your command !hug on Twitch.'], 'the start of a command');
    assert.deepEqual(await w.ask({ automation: chat(9, 'x', 'contains', 'good morning everyone') }), []);
    assert.deepEqual(await w.ask({ automation: chat(9, 'x', 'command', 'add', { platforms: ['kick'] }) }), ['!add is also answered by the automation "Song requests: !addSong".', '!add is also answered by the automation "Games: !add".'], 'the command is on Twitch only');
    assert.deepEqual(await w.ask({ automation: { id: 5, name: 'f', trigger_type: 'follow', trigger_config: {} } }), []);
    assert.deepEqual(await w.ask({ automation: chat(9, 'x', 'command', 'sweep') }), ['!sweep is also answered by the moderation command.']);
});

test('what is off does not count: a ready-made command nobody switched on, a channel with chat commands off, another command sign', async () => {
    const uptime = { automation: chat(9, 'x', 'command', 'uptime') };
    assert.deepEqual(await world().ask(uptime), []);
    const on = { overrides: [{ command_key: 'uptime' }] };
    assert.equal((await world(on).ask(uptime)).length, 1);
    assert.deepEqual(await world({ ...on, channel: { features_enabled: '{"commands":false}' } }).ask(uptime), []);
    assert.deepEqual(await world({ ...on, channel: { command_prefix: '?' } }).ask(uptime), [], '"?uptime" and "!uptime" are two lines');
});

test('a command names the automations and text to speech, not the channel\'s other commands; text to speech names both', async () => {
    const w = world({ automations: [LINEUP, chat(4, 'Reader', 'command', '!tts')], custom: [{ command_name: 'add' }], ttsPlus: { enabled: true, sources: { chat: { on: true, command: 'tts' } } } });
    assert.deepEqual(await w.ask({ command: { platform: 'twitch', names: ['add'] } }), ['!add is also answered by the automation "Games: !add".']);
    assert.deepEqual(await w.ask({ command: { platform: 'twitch', names: ['tts'] } }), ['!tts is also answered by the automation "Reader".', '!tts is also answered by text to speech.']);
    assert.deepEqual(await w.ask({ tts: ttsPlusWithDefaults(w.profile.settings.ttsPlus) }), ['!tts is also answered by the automation "Reader".']);
    assert.deepEqual(await w.ask({ tts: ttsPlusWithDefaults({ enabled: false }) }), []);
    assert.equal((await world({ automations: Array.from({ length: 9 }, (_, i) => chat(i + 1, `A${i}`, 'command', 'add')) }).ask({ command: { platform: 'twitch', names: ['add'] } })).length, 5, 'a short list');
    assert.deepEqual(await alsoAnswers({ db: null, store: { enabledAutomationsFor: async () => { throw new Error('db'); } }, profile: { id: 7 } }, { automation: LINEUP }), [], 'a hint never stops a save');
});

test('saving or switching on a command says it, on both command pages; switching off does not', async () => {
    const w = world({ automations: [LINEUP, chat(5, 'Up', 'command', 'uptime')], custom: [{ command_name: 'add', is_enabled: 0 }] });
    const a = express();
    a.use(express.json(), (req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '1' }; req.session = {}; next(); });
    const getSb = async () => ({ store: w.store });
    const old = express.Router();
    mountChannelCommandRoutes(old, { base: '/old', guard: (req, res, next) => next(), resolve: async () => ({ id: 31 }), also: (req, names) => w.ask({ command: { platform: 'twitch', names } }) });
    a.use(createWaveHRouter({ getSb, db: w.db }), createBasicsRouter({ getSb, db: w.db, bots: {} }), old);
    const s = http.createServer(a); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const send = async (method, p, body) => { const r = await fetch(`http://127.0.0.1:${s.address().port}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); assert.equal(r.status, 200, p); return r.json(); };
    const add = ['!add is also answered by the automation "Games: !add".']; const up = ['!uptime is also answered by the automation "Up".'];
    assert.deepEqual((await send('PUT', '/stream/bot/api/commands/31/add', { enabled: true })).also, add);
    assert.deepEqual((await send('PUT', '/stream/bot/api/commands/31/add', { enabled: false })).also, []);
    assert.match((await send('PUT', '/stream/bot/api/basics/commands/twitch/900000001/uptime', { enabled: true })).message, /^Saved\. .*!uptime is also answered by the automation "Up"\.$/);
    assert.doesNotMatch((await send('PUT', '/stream/bot/api/basics/commands/twitch/900000001/uptime', { enabled: false })).message, /also answered/);
    assert.match((await send('POST', '/stream/bot/api/basics/commands/twitch/900000001/starter', {})).message, /!uptime is also answered by/);
    invalidateChannelCache(31);
    assert.deepEqual((await send('POST', '/old/9/commands/uptime/toggle', { enabled: true })).also, up);
    assert.deepEqual((await send('POST', '/old/9/commands/uptime/toggle', { enabled: false })).also, []);
    assert.deepEqual((await send('PUT', '/old/9/custom/1', { response: 'hi', cooldown: 5, is_enabled: true })).also, add);
    s.closeAllConnections?.(); s.close();
});

test('the automations list shows it when one is switched on', async () => {
    const auto = { id: 2, name: 'Games: !add', enabled: false, trigger: 'chat', triggerLabel: 'Chat message or command', platforms: [], match: LINEUP.trigger_config.match, actionsCount: 1, conditionsCount: 0, lastRunAt: null, needs: [] };
    const p = await studioPage('stream-bot/automations', { locals: { automations: [auto], max: 200, hasVoice: false }, scripts: ['stream-bot.js'],
        api: { 'POST /stream/bot/api/automations/2/toggle': (url, b) => ({ enabled: b.enabled, warnings: b.enabled ? ['!add is also answered by the automation "Song requests: !addSong".'] : [] }) } });
    const sw = p.all('[data-toggle-automation]')[0];
    await p.set(sw, true); assert.equal(p.text('sb-auto-status'), 'Turned on. !add is also answered by the automation "Song requests: !addSong".');
    await p.set(sw, false); assert.equal(p.text('sb-auto-status'), 'Turned off');
});
