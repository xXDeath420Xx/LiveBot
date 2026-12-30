/*
 * How a channel answers chat commands (Studio Web, Commands): the switch, the command sign, the two waits and the greeting, on
 * Twitch as on Kick. Saved from the page, and the chat bot does what they say.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import pool from '../utils/db.js';
import { chatBotTables } from './fixtures/chat-bot-tables.js';
import { studioPage } from './fixtures/studio-page.js';
import { cleanChatSettings } from '../core/stream-bot/channel-basics/settings.js';
import { createBasicsRouter } from '../dashboard/routes/studio-web-basics.js';
import { handleMessage } from '../services/certifried-bot/command-handler.js';

test('only what was sent changes; what would not work in chat is refused', () => {
    assert.deepEqual(cleanChatSettings({}).value, {});
    assert.deepEqual(cleanChatSettings({ on: true, sign: ' ? ', cooldownChannel: '10', cooldownViewer: '', welcome: ' ' }).value, { on: true, sign: '?', cooldownChannel: 10, cooldownViewer: 0, welcome: null });
    for (const [bad, why] of [[{ sign: '' }, /1 to 5/], [{ sign: 'a b' }, /without a space/], [{ sign: '!!!!!!' }, /1 to 5/], [{ sign: '/' }, /does not work/], [{ sign: '.x' }, /does not work/],
        [{ cooldownChannel: 61 }, /0 to 60/], [{ cooldownViewer: -1 }, /0 to 300/], [{ cooldownViewer: 'x' }, /0 to 300/]]) assert.match(cleanChatSettings(bad).errors[0], why);
});

test('saved from the page for a Twitch channel: the bot answers the new sign, greets once and keeps the waits', async () => {
    const db = chatBotTables({ channel: { features_enabled: '{"commands":false,"spark":true}', cooldown_global: 3, cooldown_user: 5 }, custom: [{ command_name: 'hug', response: 'hugs', cooldown: 0 }] });
    pool.query = pool.execute = db.query;
    const store = { ensureProfile: async () => ({ id: 7, settings: {} }), getProfileByOwner: async () => ({ id: 7 }), listChannels: async () => [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }], getTwitchGrant: async () => null };
    const a = express();
    a.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '1' }; req.session = {}; next(); }, createBasicsRouter({ getSb: async () => ({ store }), db, bots: {} }));
    const s = http.createServer(a); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const api = async (method, p, body) => { const r = await fetch(`http://127.0.0.1:${s.address().port}/stream/bot/api/basics/commands${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };

    const p = await studioPage('studio-web-commands', { scripts: ['studio-web/common.js', 'studio-web/commands.js'],
        api: { 'GET /stream/bot/api/basics/commands': () => api('GET', ''), 'PUT /stream/bot/api/basics/commands/twitch/900000001': (url, b) => api('PUT', '/twitch/900000001', b) } });
    assert.deepEqual(['swc-chat-on', 'swc-chat-sign', 'swc-chat-channel', 'swc-chat-viewer', 'swc-chat-welcome'].map((id) => (id === 'swc-chat-on' ? p.$(id).checked : p.$(id).value)), [false, '!', '3', '5', '']);
    for (const [id, v] of [['swc-chat-on', true], ['swc-chat-sign', '?'], ['swc-chat-channel', '0'], ['swc-chat-viewer', '60'], ['swc-chat-welcome', 'Welcome, {{username}}.']]) await p.set(id, v);
    await p.submit('swc-chat-form');
    for (let i = 0; i < 50 && p.text('swc-chat-status') !== 'Saved.'; i++) await new Promise((r) => { setTimeout(r, 10); });
    assert.equal(p.text('swc-chat-status'), 'Saved.');
    const row = db.channels[0];
    assert.deepEqual([row.command_prefix, row.cooldown_global, row.cooldown_user, JSON.parse(row.features_enabled)], ['?', 0, 60, { commands: true, spark: true, welcome_message: 'Welcome, {{username}}.' }], 'the games are as they were');
    assert.match(p.text('swc-defaults'), /\?uptime/, 'the list shows the new sign');

    const said = [];
    // A greeting goes out by itself, after the line was handled.
    const say = async (user, message) => { await handleMessage({ platform: 'twitch', channelId: '900000001', channelName: 'maplehollow_tv', userId: user, username: `viewer${user}`, message, isBroadcaster: false, isMod: false, reply: (t) => said.push(t) }); await new Promise((r) => { setTimeout(r, 5); }); };
    await say('501', '!hug'); assert.deepEqual(said.splice(0), ['Welcome, viewer501.'], 'greeted; the old sign is quiet');
    await say('501', '?hug'); assert.deepEqual(said.splice(0), ['hugs']);
    await say('501', '?hug'); assert.deepEqual(said.splice(0), [], 'the same viewer waits a minute');
    await say('502', '?hug'); assert.deepEqual(said.splice(0), ['Welcome, viewer502.', 'hugs']);

    assert.match((await api('PUT', '/twitch/900000001', { sign: '/' })).message, /does not work/); assert.equal(row.command_prefix, '?', 'nothing is saved from a refused form');
    assert.equal((await api('PUT', '/twitch/900000001', { welcome: '' })).welcome, ''); assert.equal(row.command_prefix, '?');
    await say('503', 'hello'); assert.deepEqual(said, [], 'no greeting once it is empty');
    assert.equal((await api('PUT', '/twitch/900000009', { on: true })).status, 404, 'someone else\'s channel');
    s.closeAllConnections?.(); s.close();
});
