import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createIo } from '../core/stream-bot/live.js';
import { createIngest } from '../core/stream-bot/ingest.js';
import { createBotAccounts } from '../core/stream-bot/channel-basics/bot-accounts.js';

/*
 * The stream bot's chat goes through ONE own-bot routing layer: channel-basics wraps box.io.sendChat (own-bot-send.js) with the
 * streamer's own bot account first and live.js sendChat (the shared CertiFried bot) as the fallback. Tested through the real
 * wrapper, the real createIo and the real createBotAccounts (fake table, fake fetch, fake shared bot): the own bot is tried once
 * and the shared bot at most once, so a second routing layer inside live.js would show up as two Twitch calls or two posts.
 * No Twitch, no network, no database.
 */
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const wrapper = () => import('../core/stream-bot/channel-basics/own-bot-send.js');
const enc = { encrypt: (s) => ({ v: Buffer.from(s).toString('base64') }), decrypt: (o) => Buffer.from(o.v, 'base64').toString() };

// The bot accounts table for one profile with Twitch channel 900 (the subset of tests/wave-a-bot-accounts.test.js's fake).
function fakeDb() {
    const rows = [];
    let id = 0;
    return {
        rows,
        query: async (sql, p = []) => {
            if (/^SELECT 1 FROM/.test(sql)) return [[]];
            if (/^SELECT platform, bot_user_id FROM/.test(sql)) return [rows.map((r) => ({ platform: r.platform, bot_user_id: r.bot_user_id }))];
            if (/^INSERT INTO `stream_bot_bot_accounts`/.test(sql)) {
                const [profile_id, platform, bot_user_id, bot_login, access_token, refresh_token, expires_at, scopes] = p;
                rows.push({ id: ++id, profile_id, platform, bot_user_id, bot_login, access_token, refresh_token, expires_at, scopes, status: 'active', last_error: null });
                return [{ affectedRows: 1 }];
            }
            if (/^SELECT b\.\* FROM/.test(sql)) return [p[0] === 'twitch' && p[1] === '900' ? rows.filter((r) => r.profile_id === 7 && r.platform === 'twitch').map((r) => ({ ...r })) : []];
            if (/^UPDATE `stream_bot_bot_accounts` SET (status|last_used_at)/.test(sql)) return [{}];
            throw new Error(`unexpected SQL ${sql.slice(0, 60)}`);
        },
    };
}

async function setup({ ownBot = false, helix = 200, shared = {} } = {}) {
    const { wrapSendChatWithOwnBot } = await wrapper();
    const said = [];
    const noted = [];
    const helixCalls = [];
    globalThis.certiFriedBot = { twitchBot: { client: {}, isConnected: shared.connected !== false, joinChannel: async () => shared.join !== false,
        say: async (login, m) => { said.push([login, m]); } } };
    const fetchImpl = async (url) => {
        if (String(url).includes('/helix/chat/messages')) { helixCalls.push(url); return { status: helix, ok: helix === 200, json: async () => ({ data: [{ message_id: 'm1', is_sent: true }] }) }; }
        return { status: 500, ok: false, json: async () => ({}) };
    };
    let bots = null;
    if (ownBot !== null) {
        bots = createBotAccounts({ db: fakeDb(), encryption: enc, fetchImpl, now: () => Date.parse('2026-12-10T12:00:00Z'), twitchClient: { id: 'cid', secret: 's' } });
        if (ownBot) await bots.link(7, 'twitch', { userId: '777', login: 'maple_bot', accessToken: 'AT', refreshToken: 'RT', expiresAt: new Date('2026-12-10T16:00:00Z'), scopes: 'user:bot user:write:chat' });
        else await bots.load();
    }
    const ingest = { noteSent: (...a) => noted.push(a) };
    const io = wrapSendChatWithOwnBot(createIo({ store: {}, hub: {}, ingest }), { bots, ingest });
    return { io, said, noted, helixCalls };
}
const send = (io) => io.sendChat({ platform: 'twitch', channelId: '900', login: 'maple', text: 'hello' });

test('own bot linked: it posts once, the shared bot is not called, the echo guard is told once', async () => {
    const t = await setup({ ownBot: true });
    const r = await send(t.io);
    assert.deepEqual([r.ok, r.via], [true, 'own']);
    assert.equal(t.helixCalls.length, 1, 'the own bot is tried once');
    assert.deepEqual(t.said, []);
    assert.deepEqual(t.noted, [['twitch', '900', 'hello']]);
});

test('own bot fails: the shared bot posts once, the own bot was tried once', async () => {
    const t = await setup({ ownBot: true, helix: 503 });
    const r = await send(t.io);
    assert.deepEqual([r.ok, r.via], [true, 'shared']);
    assert.equal(t.helixCalls.length, 1, 'not retried through a second routing layer');
    assert.deepEqual(t.said, [['maple', 'hello']]);
    assert.deepEqual(t.noted, [['twitch', '900', 'hello']], 'noted once, by the shared path');
});

test('no own bot linked, or no bot accounts at all: the shared bot posts once', async () => {
    for (const ownBot of [false, null]) {
        const t = await setup({ ownBot });
        const r = await send(t.io);
        assert.equal(r.ok, true);
        assert.equal(t.helixCalls.length, 0);
        assert.deepEqual(t.said, [['maple', 'hello']], `ownBot=${ownBot}`);
    }
});

test('the shared bot keeps its own error returns, and only notes a line it is about to send', async () => {
    const down = await setup({ ownBot: false, shared: { connected: false } });
    const r1 = await send(down.io);
    assert.equal(r1.ok, false);
    assert.match(r1.error, /not connected/);
    assert.deepEqual(down.noted, [], 'nothing sent, nothing noted');
    const nojoin = await setup({ ownBot: null, shared: { join: false } });
    const r2 = await send(nojoin.io);
    assert.match(r2.error, /could not join #maple/);
    assert.deepEqual(nojoin.noted, []);
});

test('live.js has no own-bot routing of its own; channel-basics wraps sendChat once with the shared module', () => {
    const live = read('core/stream-bot/live.js');
    assert.ok(!/bot-accounts|botAccounts|ownBots|accounts\.send/.test(live), 'live.js sendChat is the shared bot only');
    const send = live.slice(live.indexOf('async function sendChat('), live.indexOf('async function postDiscord('));
    assert.ok(send.indexOf("ingest?.noteSent('twitch'") > send.indexOf('if (!joined) return'), 'Twitch: noted after the connect and join checks');
    assert.ok(send.indexOf("ingest?.noteSent('kick'") > send.indexOf('if (problem) return'), 'Kick: noted after the sign-in check');
    const basics = read('core/stream-bot/channel-basics/index.js');
    assert.match(basics, /wrapSendChatWithOwnBot\(box\.io, \{ bots, ingest: /);
    assert.equal((basics.match(/box\.io\.sendChat =/g) || []).length, 0, 'no second inline wrapper');
});

test('the own bot account\'s own chat lines are never taken as triggers', async () => {
    const handled = [];
    const store = { profilesForChannel: async () => [{ profileId: 1 }], getProfile: async () => ({ id: 1, enabled: true, storeChat: false }), insertEvent: async () => 1 };
    const engine = { handleEvent: async (p, ev) => { handled.push(ev.message); } };
    const ingest = createIngest({ store, engine, feed: { publish() {} }, isOwnBot: (p, id) => p === 'twitch' && id === '555' });
    const chat = (id, message) => ({ platform: 'twitch', type: 'chat', channelId: '900', user: { id, login: 'u', roles: [] }, message });
    // isEcho is the guard accept() applies before the engine runs
    assert.equal(ingest.isEcho(chat('555', '!hello')), true);
    assert.equal(ingest.isEcho(chat('777', '!hello')), false);
});
