/*
 * One Kick sign-in on Stream bot > Connections: it links the channel, gives it the chat bot with everything off, and the bot can
 * talk there without Kick Defender. A channel linked without it says so on the checklist and the Commands page.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
process.env.KICK_CLIENT_ID ||= 'app';
process.env.BOT_ENCRYPTION_KEY ||= 'cd'.repeat(32);
const { default: pool } = await import('../utils/db.js');
const { chatBotTables } = await import('./fixtures/chat-bot-tables.js');
const db = chatBotTables({ channel: { platform: 'kick', channel_id: '800000001', channel_name: 'maple', defender_enabled: 0, features_enabled: '{"added_by":"stream_bot","commands":true}' }, custom: [{ command_name: 'hug', response: 'hugs' }, { command_name: 'join', response: 'the queue is open' }] });
pool.query = pool.execute = db.query;
const { makeResolveChannel } = await import('../services/certifried-bot/defender/channel-tokens.js');
const { ensureChatChannel, addedByStreamBot, pauseProvisionedChatChannel, resumeChatChannel, removeProvisionedChatChannel, NEW_KICK_FEATURES } = await import('../services/certifried-bot/chat-channels.js');
const { handleMessage } = await import('../services/certifried-bot/command-handler.js');
const { default: signIn, linkKickToStreamBot } = await import('../dashboard/routes/auth-tokes-bot.js');
const { KICK_LINK_PATH } = await import('../core/stream-bot/kick-scopes.js');
const { readyList } = await import('../core/stream-bot/ready.js');
const { kickWaiting } = await import('../dashboard/routes/studio-web-basics.js');
const { createWaveHRouter } = await import('../dashboard/routes/studio-web-wave-h.js');
const { studioPage, renderView } = await import('./fixtures/studio-page.js');
const { kickBotStatus } = await import('../core/stream-bot/kick-scopes.js');
const quiet = { info() {}, warn() {}, error() {} };

test('the channel\'s sign-in is there with Kick Defender off; Defender itself acts only where it is switched on', async () => {
    const row = { broadcaster_id: '800000001', connection_id: 1, access_token: 'enc', refresh_token: null, expires_at: null, scopes: 'chat:write' };
    const deps = { pool: { execute: async (sql) => { assert.match(sql, /pc\.platform_id AS account_id/); return [/defender_enabled = 1/.test(sql) ? [] : [row]]; } }, decryptToken: () => 'plain', refresh: async () => null };
    assert.equal((await makeResolveChannel(deps)('800000001')).token, 'plain');
    row.account_id = 800000001;
    assert.equal((await makeResolveChannel(deps)('800000001')).accountId, '800000001', 'whose sign-in it is');
    assert.equal(await makeResolveChannel({ ...deps, defendedOnly: true })('800000001'), null);
});

test('Sign in with Kick needs the CertiFried account it links to, and never links while helping on someone else\'s channel', async () => {
    let user = null; let session = {};
    const a = express();
    a.use((req, res, next) => { req.user = user; req.session = session; next(); }, signIn);
    const s = http.createServer(a); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const go = async (p) => (await fetch(`http://127.0.0.1:${s.address().port}${p}`, { redirect: 'manual' })).headers.get('location');
    assert.equal(await go(KICK_LINK_PATH), `/auth/discord?returnTo=${encodeURIComponent(KICK_LINK_PATH)}`);
    user = { id: '1' };
    const kick = new URL(await go(KICK_LINK_PATH));
    assert.equal(kick.host, 'id.kick.com'); assert.match(kick.searchParams.get('scope'), /chat:write/, 'the permission to talk is asked for in the same sign-in');
    assert.deepEqual([session.kickLinkStreamBot, session.tokesReturnTo], [true, '/stream/bot/connections']);
    await go('/tokes-bot/auth/kick?returnTo=/kick&link=1');
    assert.equal(session.kickLinkStreamBot, false, 'the Kick Defender page\'s sign-in links nothing');
    session = { cfEditFor: { profileId: 7 } };
    assert.equal(await go(KICK_LINK_PATH), '/stream/bot/connections');
    s.closeAllConnections?.(); s.close();
});

/** The stream bot's store as far as linking needs it. */
function streamBot({ takenBy = null, unlinked = [] } = {}) {
    const settings = { unlinkedChatChannels: unlinked }; const links = [];
    return { links, settings, ingest: { invalidate() {} }, io: { invalidate() {} }, store: {
        ensureProfile: async () => ({ id: 3 }), getProfile: async () => ({ id: 3, settings }), setSettingsKey: async (id, k, v) => { settings[k] = v; },
        linkChannel: async (id, c) => { if (takenBy) return { ok: false }; links.push({ id, ...c }); return { ok: true }; } } };
}

test('the channel that signed in is linked; one another account has is refused; one that was unlinked comes back on', async () => {
    const sb = streamBot(); const asked = [];
    const fake = { query: async (sql, p) => { asked.push([sql, p]); return [{ affectedRows: 1 }]; } };
    const kickUser = { user_id: 800000001, name: 'Maple' };
    assert.equal(await linkKickToStreamBot({ id: '1' }, kickUser, { sb, db: fake }), 'ok=kick_ready');
    assert.deepEqual(sb.links, [{ id: 3, platform: 'kick', platformUserId: '800000001', login: 'maple', displayName: 'Maple', verifiedVia: 'kick_chat_bot' }]);
    assert.equal(asked.length, 0, 'a channel that was not unlinked keeps its switch as it is');
    assert.equal(await linkKickToStreamBot({ id: '1' }, kickUser, { sb: streamBot({ takenBy: 9 }), db: fake }), 'error=channel_taken');
    const back = streamBot({ unlinked: [{ platform: 'kick', channelId: '800000001' }] });
    await linkKickToStreamBot({ id: '1' }, kickUser, { sb: back, db: fake });
    assert.deepEqual([asked.length, /SET is_enabled = 1/.test(asked[0][0]), asked[0][1], back.settings.unlinkedChatChannels], [1, true, ['kick', '800000001'], null]);
});

/** tokes_channels with one Kick channel and the sign-in it hangs on. */
function kickRow(over = {}) {
    const row = { id: 5, platform: 'kick', channel_id: '800000001', channel_name: 'maple', is_enabled: 1, defender_enabled: 0, features_enabled: JSON.stringify(NEW_KICK_FEATURES), conn_id: 6, user_id: 7, tokenless: 0, ...over };
    const gone = [];
    return { row, gone, query: async (sql, p) => {
        if (/^DELETE FROM (\w+)/.test(sql)) { gone.push(/^DELETE FROM (\w+)/.exec(sql)[1]); return [{ affectedRows: 1 }]; }
        if (/^UPDATE tokes_channels SET is_enabled = (\d)/.test(sql)) { row.is_enabled = Number(/is_enabled = (\d)/.exec(sql)[1]); return [{ affectedRows: 1 }]; }
        if (/COUNT\(\*\)/.test(sql)) return [[{ n: 0 }]];
        return [String(p[1]) === row.channel_id ? [row] : []];
    } };
}

test('unlinking switches off a Kick channel the stream bot added and linking brings it back; one with Kick Defender on is left alone', async () => {
    const who = { platform: 'kick', channelId: '800000001' }; const opts = { bot: null, log: quiet };
    const mine = kickRow();
    assert.deepEqual(await pauseProvisionedChatChannel(mine, who, opts), { paused: true }); assert.equal(mine.row.is_enabled, 0);
    await resumeChatChannel(mine, who); assert.equal(mine.row.is_enabled, 1);
    assert.deepEqual((await removeProvisionedChatChannel(mine, who, opts)).deleted, { tokes_channels: 1, tokes_platform_connections: 1, tokes_users: 1 });
    for (const other of [kickRow({ defender_enabled: 1 }), kickRow({ features_enabled: null }), kickRow({ features_enabled: '{"commands":true}' })]) {
        assert.deepEqual(await pauseProvisionedChatChannel(other, who, opts), { paused: false }); assert.equal(other.row.is_enabled, 1);
        assert.deepEqual((await removeProvisionedChatChannel(other, who, opts)).deleted, {}); assert.deepEqual(other.gone, []);
    }
    assert.equal(addedByStreamBot({ platform: 'twitch', features_enabled: NEW_KICK_FEATURES }), false);
    let insert = null;
    await ensureChatChannel({ execute: async (sql, p) => { if (/^\s*INSERT/.test(sql)) insert = p; return [/^\s*INSERT/.test(sql) ? { insertId: 1 } : []]; } },
        { platform: 'kick', ownerId: 1, connectionId: 2, channelId: '800000001', channelName: 'maple', defenderEnabled: 0, featuresEnabled: NEW_KICK_FEATURES });
    assert.deepEqual(insert.slice(-2), [0, '{"added_by":"stream_bot"}'], 'Kick Defender off, no commands, no filters');
});

test('in that channel\'s chat only what the streamer switched on answers: Kick Defender\'s own commands wait for Kick Defender', async () => {
    const said = [];
    const say = (message, i) => handleMessage({ platform: 'kick', channelId: '800000001', channelName: 'maple', userId: `70000000${i}`, username: 'viewer', message, isBroadcaster: false, isMod: false, reply: (t) => said.push(t) });
    await say('!ping', 1); await say('!kbd-info', 2);
    assert.deepEqual(said, []);
    await say('!hug', 3); await say('!join', 4);
    assert.deepEqual(said, ['hugs', 'the queue is open'], 'the streamer\'s own command answers, also when Kick Defender has one of that name');
    db.channels[0].defender_enabled = 1;
    await say('!ping', 5);
    assert.match(said[2], /KBD is responding/);
});

test('the checklist says the bot is connected but cannot talk on Kick, instead of "connected"', () => {
    const kick = (canTalk) => readyList({ channels: [{ platform: 'twitch', name: 'maple', ok: true }, { platform: 'kick', name: 'maple', ok: true, canTalk }] }).items[0];
    assert.deepEqual([kick(false).state, kick(false).text, kick(false).action], ['warn', 'The bot is connected to Kick, but it cannot talk there yet', 'Let it talk']);
    assert.deepEqual([kick(true).state, kick(true).text], ['ok', 'The bot is connected to Twitch and Kick']);
    assert.equal(kick(undefined).state, 'ok', 'not known: nothing claimed');
});

test('the Commands page says why Kick is missing; Connections has one sign-in, and a button for missing events', async () => {
    const store = { listChannels: async () => [{ platform: 'kick', platform_user_id: '800000001' }, { platform: 'youtube', platform_user_id: 'UC1' }] };
    assert.deepEqual([await kickWaiting(store, 3, []), await kickWaiting(store, 3, [{ platform: 'kick', channelId: '800000001' }])], [true, false]);
    const page = async (waiting) => studioPage('studio-web-commands', { scripts: ['studio-web/common.js', 'studio-web/commands-own.js', 'studio-web/commands.js'],
        api: { 'GET /stream/bot/api/commands': { channels: [], kickWaiting: waiting, variables: [], choices: {} }, 'GET /stream/bot/api/basics/commands': { channels: [], kickWaiting: waiting, publicPage: {} } } });
    const p = await page(true);
    for (const id of ['swo-state', 'swc-defaults']) assert.match(p.text(id), /The bot cannot talk on your Kick channel yet\.\s*Choose Sign in to Kick on Connections/, id);
    assert.match((await page(false)).text('swo-state'), /Link a channel on Connections first/);
    const a = express(); const sb = { store: { ...store, ensureProfile: async () => ({ id: 3 }) } };
    a.use((req, res, next) => { req.isAuthenticated = () => true; req.user = { id: '1' }; req.session = {}; next(); }, createWaveHRouter({ getSb: async () => sb, db: { query: async () => [[]] } }));
    const s = http.createServer(a); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    assert.equal((await (await fetch(`http://127.0.0.1:${s.address().port}/stream/bot/api/commands`)).json()).kickWaiting, true);
    s.closeAllConnections?.(); s.close();
    const channel = (kickBot, missing) => ({ id: 1, platform: 'kick', platformLabel: 'Kick', login: 'maple', displayName: 'Maple', verifiedVia: 'kick_chat_bot', health: { ok: !missing.length, webhook: { known: true, chat: true, missing }, lastChatAt: null, kickBot } });
    const html = (c) => renderView('stream-bot/connections', { notice: null, channels: [c], linkable: [], grant: null, scopes: [], reapprove: [], tipSources: [], tipOptions: { kofi: [], fourthwall: [], throne: false, bmac: false }, heart: { pulsoid: { configured: false }, source: null }, botSettings: { storeChat: false, webhookAllowHosts: [] }, youtube: { enabled: false, text: '' } });
    const ok = html(channel(kickBotStatus({ hasToken: true, scopes: null }), []));
    assert.match(ok, /<dt>Sending chat<\/dt><dd>Ready<\/dd>/); assert.doesNotMatch(ok, /data-kick-subscribe/); assert.doesNotMatch(ok, /Kick Defender/);
    assert.match(ok, /href="\/tokes-bot\/auth\/kick\?returnTo=\/stream\/bot\/connections&amp;link=1">Sign in with another Kick account</); assert.match(ok, /linked through Kick sign-in/);
    const bad = html(channel(kickBotStatus(null), ['channel.followed']));
    assert.match(bad, /<dt>Sending chat<\/dt><dd>The bot cannot talk here yet<\/dd>/); assert.match(bad, /data-kick-subscribe>Ask Kick for the missing events</); assert.doesNotMatch(bad, /Unlink and link/);
});
