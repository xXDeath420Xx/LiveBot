import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createBotAccounts, isOwnBotSync, _setBotAccountsForTests } from '../core/stream-bot/channel-basics/bot-accounts.js';
import { createSelfEcho, selfEchoes, BUS_NAME, normText } from '../core/stream-bot/channel-basics/self-echo.js';
import { createCacheBus, receiveForTest } from '../core/cache-bus.js';
import { createIngest } from '../core/stream-bot/ingest.js';
import { createRelay } from '../core/stream-bot/relay/index.js';
import { relayOf } from '../core/stream-bot/relay/settings.js';
import { createFeed } from '../core/stream-bot/feed.js';
import { createAiRouter } from '../core/stream-bot/ai-chat/router.js';
import { reloadBotAccounts } from '../core/stream-bot/channel-basics/bot-accounts.js';
import { wrapSendChatWithOwnBot } from '../core/stream-bot/channel-basics/own-bot-send.js';
import { createStreamActions } from '../core/stream-bot/stream-actions.js';
import { createLiveTools } from '../core/stream-bot/live-tools.js';
import { normaliseTwitch } from '../core/stream-bot/events.js';
import { echoLine } from '../core/stream-bot/channel-basics/self-echo.js';

/*
 * Reply as the streamer (owner-approved 2026-12-10): the channel's OWN Twitch / Kick account linked as the "own bot account".
 * Fake table, fake fetch, fake chat: nothing reaches Twitch, Kick, a database or a model.
 *   - a self link: the streamer's own lines are handled by the four loop guards (channel bot command handler, stream bot ingest,
 *     relay, AI helper); only the echoes of CertiFried's sends are dropped
 *   - echo by the returned message id; an echo before the send answers (pending text record) is dropped once, and the same words
 *     typed by the streamer afterwards are handled; the records cross processes on the cache bus
 *   - a separate bot account is still ignored outright
 *   - the Twitch and Kick link callbacks accept the channel account; view() says self: true
 */
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const enc = { encrypt: (s) => ({ v: Buffer.from(s).toString('base64') }), decrypt: (o) => Buffer.from(o.v, 'base64').toString() };
const CH = '900000001';          // MapleHollow_TV's Twitch channel = the streamer's own account
const KCH = '4242';              // her Kick channel
const OTHER = '900000002';       // another streamer, who links a separate bot account

function fakeDb() {
    const rows = [];
    const channels = [{ profile_id: 7, platform: 'twitch', platform_user_id: CH, login: 'maplehollow_tv' }, { profile_id: 7, platform: 'kick', platform_user_id: KCH, login: 'maplehollow' },
        { profile_id: 8, platform: 'twitch', platform_user_id: OTHER, login: 'wren_tv' }];
    let id = 0;
    return {
        rows, channels,
        query: async (sql, p = []) => {
            if (/^SELECT 1 FROM/.test(sql)) return [[]];
            if (/^SELECT platform, bot_user_id FROM `stream_bot_bot_accounts`$/.test(sql)) return [rows.map((r) => ({ platform: r.platform, bot_user_id: r.bot_user_id }))];
            if (/^SELECT b\.platform, b\.bot_user_id, b\.profile_id FROM `stream_bot_bot_accounts` b JOIN `stream_bot_channels` c/.test(sql)) {
                return [rows.filter((r) => channels.some((c) => c.profile_id === r.profile_id && c.platform === r.platform && c.platform_user_id === r.bot_user_id))
                    .map((r) => ({ platform: r.platform, bot_user_id: r.bot_user_id, profile_id: r.profile_id }))];
            }
            if (/^INSERT INTO `stream_bot_bot_accounts`/.test(sql)) {
                const [profile_id, platform, bot_user_id, bot_login, access_token, refresh_token, expires_at, scopes] = p;
                const old = rows.find((r) => r.profile_id === profile_id && r.platform === platform);
                if (old) Object.assign(old, { bot_user_id, bot_login, access_token, refresh_token, expires_at, scopes, status: 'active', last_error: null });
                else rows.push({ id: ++id, profile_id, platform, bot_user_id, bot_login, access_token, refresh_token, expires_at, scopes, status: 'active', last_error: null });
                return [{ affectedRows: 1 }];
            }
            if (/^SELECT b\.\* FROM/.test(sql)) {
                const c = channels.find((x) => x.platform === p[0] && x.platform_user_id === p[1]);
                return [c ? rows.filter((r) => r.profile_id === c.profile_id && r.platform === c.platform).map((r) => ({ ...r })) : []];
            }
            if (/^UPDATE `stream_bot_bot_accounts` SET status/.test(sql)) { const r = rows.find((x) => x.id === p[2]); if (r) { r.status = p[0]; r.last_error = p[1]; } return [{}]; }
            if (/^UPDATE `stream_bot_bot_accounts` SET last_used_at/.test(sql)) return [{}];
            if (/^SELECT platform, platform_user_id, login FROM `stream_bot_channels` WHERE profile_id = \?/.test(sql)) return [channels.filter((c) => c.profile_id === p[0])];
            if (/^SELECT platform, bot_user_id, bot_login, status/.test(sql)) return [rows.filter((r) => r.profile_id === p[0])];
            if (/^DELETE FROM `stream_bot_bot_accounts` WHERE profile_id = \? AND platform = \? AND bot_user_id = \?/.test(sql)) {
                const i = rows.findIndex((r) => r.profile_id === p[0] && r.platform === p[1] && r.bot_user_id === p[2]); if (i >= 0) rows.splice(i, 1); return [{ affectedRows: i >= 0 ? 1 : 0 }];
            }
            if (/^DELETE FROM `stream_bot_bot_accounts` WHERE profile_id = \? AND platform = \?/.test(sql)) { const i = rows.findIndex((r) => r.profile_id === p[0] && r.platform === p[1]); if (i >= 0) rows.splice(i, 1); return [{ affectedRows: i >= 0 ? 1 : 0 }]; }
            throw new Error(`unexpected SQL ${sql.slice(0, 80)}`);
        },
    };
}
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const EXP = new Date(Date.parse('2026-12-10T16:00:00Z'));

/** A bot accounts instance with its own echo registry and clock. responder(url, body) → response. */
function setup(responder = () => json(200, { data: [{ message_id: 'm-1', is_sent: true }] }), { echoes = null } = {}) {
    let t = Date.parse('2026-12-10T12:00:00Z');
    const now = () => t;
    const db = fakeDb();
    const calls = [];
    const reg = echoes || createSelfEcho({ now });
    const fetchImpl = async (url, o) => { calls.push({ url, body: o?.body ? JSON.parse(o.body) : null }); return responder(url, o?.body ? JSON.parse(o.body) : null, calls); };
    const b = createBotAccounts({ db, encryption: enc, fetchImpl, now, echoes: reg, twitchClient: { id: 'cid', secret: 's' }, kickClient: { id: 'kid', secret: 'ks' } });
    return { b, db, calls, reg, now, tick: (ms) => { t += ms; } };
}
const linkSelfTwitch = (b) => b.link(7, 'twitch', { userId: CH, login: 'maplehollow_tv', accessToken: 'AT', refreshToken: 'RT', expiresAt: EXP, scopes: 'user:bot user:read:chat user:write:chat', self: true });
const linkSeparate = (b) => b.link(8, 'twitch', { userId: '777', login: 'wren_bot', accessToken: 'AT2', refreshToken: 'RT2', expiresAt: EXP });
const shared = () => { const sent = []; return { sent, fn: async (m) => { sent.push(m); return { ok: true }; } }; };
const lineOf = (messageId, text, channelId = CH) => ({ channelId, messageId, text });

test('self-echo registry: id match, pending text matched once, later identical line handled, cancel, /me and @reply forms', () => {
    let t = 0;
    const r = createSelfEcho({ now: () => t });
    // by id
    const a = r.expect('twitch', CH, CH, 'Commands: !lurk');
    r.sent(a, 'twitch', 'id-1');
    assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'id-1', text: 'Commands: !lurk' }), true);
    assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'id-1', text: 'Commands: !lurk' }), true, 'the same line at a second guard');
    assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'id-2', text: 'Commands: !lurk' }), false, 'the streamer typing the same words: handled');
    // pending text, before the answer
    const b = r.expect('kick', KCH, KCH, '/me waves  at chat');
    assert.equal(r.isEcho({ platform: 'kick', channelId: KCH, userId: '999', messageId: 'k-1', text: 'waves at chat' }), false, 'another sender never matches');
    assert.equal(r.isEcho({ platform: 'kick', channelId: KCH, userId: KCH, messageId: 'k-1', text: 'Waves at chat' }), true, 'echo before the answer');
    assert.equal(r.isEcho({ platform: 'kick', channelId: KCH, userId: KCH, messageId: 'k-1', text: 'Waves at chat' }), true, 'same line, another guard');
    assert.equal(r.isEcho({ platform: 'kick', channelId: KCH, userId: KCH, messageId: 'k-2', text: 'Waves at chat' }), false, 'consumed once');
    r.sent(b, 'kick', 'k-1');
    // a threaded reply that comes back with "@name " in front
    r.expect('twitch', CH, CH, 'you have 5 points');
    assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'r-1', text: '@viewer1 you have 5 points' }), true);
    // cancelled (the send failed; the shared bot sent it): no record left
    const c = r.expect('twitch', CH, CH, 'failed one');
    r.cancel(c);
    assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'x', text: 'failed one' }), false);
    // TTL: an unmatched record goes after 15 s
    r.expect('twitch', CH, CH, 'late');
    t += 16_000;
    assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'y', text: 'late' }), false);
    assert.equal(normText('  /ME  Hello   There '), 'hello there');
});

test('self link: the streamer\'s own lines are not ignored; a send as the streamer is; its echo (by the returned id) is', async () => {
    const { b, calls } = setup((url) => (url.includes('/helix/chat/messages') ? json(200, { data: [{ message_id: 'tw-sent-1', is_sent: true }] }) : json(500, {})));
    await linkSelfTwitch(b);
    assert.equal(b.isOwnBot('twitch', CH), false, 'no line: the streamer is a chatter, not a bot');
    assert.equal(b.isOwnBot('twitch', CH, lineOf('s-1', '!lurk')), false, 'the streamer typing a command is handled');
    assert.equal(b.isSelf('twitch', CH), true);
    const s = shared();
    const r = await b.send({ platform: 'twitch', channelId: CH, text: 'MapleFan is lurking', fallback: s.fn });
    assert.deepEqual([r.ok, r.via, r.self, r.messageId], [true, 'own', true, 'tw-sent-1']);
    assert.deepEqual(calls[0].body, { broadcaster_id: CH, sender_id: CH, message: 'MapleFan is lurking' }, 'sent as the channel itself');
    assert.equal(b.isOwnBot('twitch', CH, lineOf('tw-sent-1', 'MapleFan is lurking')), true, 'its echo is dropped');
    assert.equal(b.isOwnBot('twitch', CH, lineOf('s-2', 'MapleFan is lurking')), false, 'the same words typed by the streamer are handled');
    assert.equal(b.isOwnBot('twitch', CH, lineOf('s-3', 'MapleFan is lurking', '123')), false, 'the streamer chatting in someone else\'s channel');
});

test('an echo that arrives before the send answers is dropped once (pending record); the streamer\'s identical line after the TTL is handled', async () => {
    const seen = [];
    let box = null;
    // The answer carries no id here (the text record is then all there is), and the echo arrives during the HTTP call.
    const { b, tick } = box = setup((url, body) => {
        if (url.includes('/helix/chat/messages')) {
            seen.push(box.b.isOwnBot('twitch', CH, lineOf('k-echo', body.message)));   // the channel bot sees it
            seen.push(box.b.isOwnBot('twitch', CH, lineOf('k-echo', body.message)));   // and the stream bot's ingest, same line
            return json(200, { data: [{ is_sent: true }] });
        }
        return json(500, {});
    });
    await linkSelfTwitch(b);
    const r = await b.send({ platform: 'twitch', channelId: CH, text: 'Next stream: Friday', fallback: shared().fn });
    assert.deepEqual([r.ok, r.via, r.self], [true, 'own', true]);
    assert.deepEqual(seen, [true, true], 'dropped by both guards that saw it');
    assert.equal(b.isOwnBot('twitch', CH, lineOf('k-typed', 'Next stream: Friday')), false, 'consumed once: a second line with the same words is handled');
    tick(16_000);
    assert.equal(b.isOwnBot('twitch', CH, lineOf('k-later', 'Next stream: Friday')), false, 'after the TTL: handled');
    // With an id in the answer: the echo before the answer still matches by text, and later by the id
    const seen2 = [];
    const x = setup((url, body) => { seen2.push(x.b.isOwnBot('twitch', CH, lineOf('e-1', body.message))); return json(200, { data: [{ message_id: 'e-1', is_sent: true }] }); });
    await linkSelfTwitch(x.b);
    await x.b.send({ platform: 'twitch', channelId: CH, text: 'Hello chat', fallback: shared().fn });
    assert.deepEqual(seen2, [true]);
    assert.equal(x.b.isOwnBot('twitch', CH, lineOf('e-1', 'Hello chat')), true, 'the relay or AI helper sees the same line later');
    assert.equal(x.b.isOwnBot('twitch', CH, lineOf('e-2', 'hello chat')), false);
});

test('a send that fails as the streamer leaves no record: the shared bot sends, and the streamer\'s same words are handled', async () => {
    const { b } = setup(() => json(503, {}));
    await linkSelfTwitch(b);
    const s = shared();
    const r = await b.send({ platform: 'twitch', channelId: CH, text: 'oops', fallback: s.fn });
    assert.equal(r.via, 'shared');
    assert.deepEqual(s.sent, ['oops']);
    assert.equal(b.isOwnBot('twitch', CH, lineOf('t-1', 'oops')), false);
});

test('a separate bot account is still ignored outright, line or no line; the self link is derived on load (no column)', async () => {
    const { b, db } = setup();
    await linkSeparate(b);
    await linkSelfTwitch(b);
    assert.equal(b.isOwnBot('twitch', '777'), true);
    assert.equal(b.isOwnBot('twitch', '777', lineOf('z-1', 'anything', OTHER)), true);
    assert.equal(b.isOwnBot('twitch', '777', lineOf('z-2', 'anything', '123')), true, 'everywhere, as before');
    // a fresh instance (another process, a restart) works it out from the channel rows
    const c = createBotAccounts({ db, encryption: enc, echoes: createSelfEcho() });
    await c.load();
    assert.equal(c.isOwnBot('twitch', '777'), true);
    assert.equal(c.isOwnBot('twitch', CH), false);
    assert.equal(c.isSelf('twitch', CH), true);
    // an account that is someone's separate bot AND a channel's own account stays ignored (the old rule wins)
    db.channels.push({ profile_id: 9, platform: 'twitch', platform_user_id: '777' });
    db.rows.push({ id: 99, profile_id: 9, platform: 'twitch', bot_user_id: '777', bot_login: 'wren_bot', status: 'active' });
    await c.load();
    assert.equal(c.isOwnBot('twitch', '777'), true);
    const v9 = (await c.view(9)).twitch;
    assert.deepEqual([v9.self, v9.shared], [false, true], 'the page must not promise that its own commands work');
    // view() tells the page who posts
    const v = await b.view(7);
    assert.equal(v.twitch.self, true);
    assert.equal((await b.view(8)).twitch.self, false);
    assert.ok(!/access|refresh|"AT"|QVQ/.test(JSON.stringify(v)), 'no tokens');
    // unlinking the channel takes its self link with it (kept, it would count as a separate bot and hide the streamer's chat)
    assert.equal(await b.unlinkSelf(8, 'twitch', OTHER), false, 'a separate bot account is not a self link');
    assert.equal(await b.unlinkSelf(7, 'twitch', CH), true);
    assert.equal((await b.view(7)).twitch, null);
    assert.equal(b.isOwnBot('twitch', '777'), true, 'the other streamer\'s bot is untouched');
    const route = read('dashboard/routes/stream-bot.js');
    const del = route.slice(route.indexOf("router.delete('/stream/bot/api/channels/:id'"), route.indexOf('// ── YouTube Live (H-741): look for a live broadcast now'));
    assert.match(del, /\.unlinkSelf\(profile\.id, before\.platform, before\.platform_user_id\)/);
});

test('cross-process: a send from cf-dashboard puts its echo record in the bot process through the cache bus', async () => {
    let t = Date.parse('2026-12-10T12:00:00Z');
    const now = () => t;
    const botBus = createCacheBus({ origin: 'bot', log: { warn() {} } });
    const dashBus = createCacheBus({ origin: 'dash', log: { warn() {} } });
    const botEchoes = createSelfEcho({ now });
    botBus.register(BUS_NAME, (m) => botEchoes.apply(m));
    await dashBus.attach({ pub: { publish: async (ch, raw) => botBus.receive(raw) }, sub: null });
    const dashEchoes = createSelfEcho({ now, publish: (m) => dashBus.publish(BUS_NAME, [m]) });
    const tickBus = () => new Promise((r) => setTimeout(r, 5));
    let early = null;
    const { b } = setup(async (url, body) => {
        await tickBus();
        early = botEchoes.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'd-1', text: body.message });   // the bot process reads chat
        return json(200, { data: [{ message_id: 'd-1', is_sent: true }] });
    }, { echoes: dashEchoes });
    await linkSelfTwitch(b);
    await b.send({ platform: 'twitch', channelId: CH, text: 'Clip saved: thanks!', fallback: shared().fn });
    await tickBus();
    assert.equal(early, true, 'the record reached the bot process before the echo');
    assert.equal(botEchoes.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'd-1', text: 'Clip saved: thanks!' }), true, 'and the id after the answer');
    assert.equal(botEchoes.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'd-2', text: 'Clip saved: thanks!' }), false);
    assert.equal(botBus.status().applied >= 2, true);
    // The process-wide registry listens on the real bus name
    receiveForTest(JSON.stringify({ o: 'elsewhere', n: BUS_NAME, a: [{ k: 'expect', ref: 'r-test-1', platform: 'kick', channelId: KCH, senderId: KCH, text: 'From the dashboard' }] }));
    assert.equal(selfEchoes.isEcho({ platform: 'kick', channelId: KCH, userId: KCH, messageId: 'q-1', text: 'from the dashboard' }), true);
    _setBotAccountsForTests(null);
    receiveForTest(JSON.stringify({ o: 'elsewhere', n: BUS_NAME, a: [{ k: 'expect', ref: 'r-test-2', platform: 'kick', channelId: KCH, senderId: KCH, text: 'before load' }] }));
    assert.equal(isOwnBotSync('kick', KCH, lineOf('q-2', 'before load', KCH)), true, 'echoes are known even before the account list loads');
    assert.equal(isOwnBotSync('kick', KCH, lineOf('q-3', 'typed by the streamer', KCH)), false);
});

test('a link in another process reloads the account lists here (cache bus)', async () => {
    const { b, db } = setup();
    _setBotAccountsForTests(b);
    assert.equal(isOwnBotSync('twitch', '777'), false);
    db.rows.push({ id: 50, profile_id: 8, platform: 'twitch', bot_user_id: '777', bot_login: 'wren_bot', status: 'active' });
    receiveForTest(JSON.stringify({ o: 'dash', n: 'core/stream-bot/channel-basics/bot-accounts.js#reload', a: [] }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(isOwnBotSync('twitch', '777'), true);
    _setBotAccountsForTests(null);
});

test('guard 1, the channel bot (command-handler): the streamer\'s command is handled, the echo and a separate bot are not', async () => {
    const { b } = setup((url, body) => json(200, { data: [{ message_id: `h-${body.message.length}`, is_sent: true }] }));
    await linkSelfTwitch(b);
    await linkSeparate(b);
    _setBotAccountsForTests(b);
    try {
        const { ignoreOwnBotLine } = await import('../services/certifried-bot/command-handler.js');
        const ctx = (userId, messageId, message, channelId = CH) => ({ platform: 'twitch', channelId, userId, messageId, message });
        assert.equal(ignoreOwnBotLine(ctx(CH, 'c-1', '!uptime')), false, 'the streamer types !uptime: answered');
        const r = await b.send({ platform: 'twitch', channelId: CH, text: 'Live for 2 hours', fallback: shared().fn });
        assert.equal(ignoreOwnBotLine(ctx(CH, r.messageId, 'Live for 2 hours')), true, 'the reply coming back: ignored');
        assert.equal(ignoreOwnBotLine(ctx('777', 'c-2', '!uptime', OTHER)), true, 'a separate bot account: ignored');
        assert.equal(ignoreOwnBotLine(ctx('5550001', 'c-3', '!uptime')), false, 'a viewer');
    } finally { _setBotAccountsForTests(null); }
    const src = read('services/certifried-bot/command-handler.js');
    assert.match(src, /if \(ignoreOwnBotLine\(\{ platform, channelId, userId, messageId, message, sourceMessageId, sourceChannelId \}\)\) return;/);
    assert.ok(!/if \(isOwnBotSync\(platform, userId\)\) return;/.test(src), 'no guard without the line');
});

test('guard 2, the stream bot (ingest): the streamer\'s chat runs automations; the echo does not', async () => {
    const { b } = setup(() => json(200, { data: [{ message_id: 'i-echo', is_sent: true }] }));
    await linkSelfTwitch(b);
    const handled = [];
    const store = { profilesForChannel: async () => [{ profileId: 7 }], getProfile: async () => ({ id: 7, enabled: true, storeChat: false }), insertEvent: async () => 1 };
    const engine = { handleEvent: async (p, ev) => { handled.push(ev.message); } };
    const ingest = createIngest({ store, engine, feed: { publish() {} }, isOwnBot: (p, id, line) => b.isOwnBot(p, id, line) });
    const chat = (messageId, text) => ({ broadcaster_user_id: CH, chatter_user_id: CH, chatter_user_login: 'maplehollow_tv', chatter_user_name: 'MapleHollow_TV', message_id: messageId, message: { text }, badges: [{ set_id: 'broadcaster' }] });
    await ingest.twitch('channel.chat.message', chat('g-1', '!hug everyone'), 'channel.chat.message');
    await b.send({ platform: 'twitch', channelId: CH, text: 'MapleHollow hugs everyone', fallback: shared().fn });
    await ingest.twitch('channel.chat.message', chat('i-echo', 'MapleHollow hugs everyone'), 'channel.chat.message');
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(handled, ['!hug everyone']);
    assert.equal(ingest.isEcho({ type: 'chat', platform: 'twitch', channelId: CH, user: { id: CH }, message: 'hi', metadata: { messageId: 'g-2' } }), false);
    const src = read('core/stream-bot/index.js');
    assert.match(src, /isOwnBot: \(p, id, line\) => ownBotSync\(p, id, line\)/);
});

test('guard 3, the relay: the streamer\'s lines are relayed; the echo of a send is not', async () => {
    const { b } = setup(() => json(200, { data: [{ message_id: 'rl-echo', is_sent: true }] }));
    await linkSelfTwitch(b);
    await linkSeparate(b);
    const sent = [];
    const relay = createRelay({
        settingsOf: async () => relayOf({ enabled: true, holdSeconds: 0, routes: { 'twitch>kick': true } }),
        channelsFor: async () => [{ platform: 'twitch', platform_user_id: CH, login: 'maplehollow_tv' }, { platform: 'kick', platform_user_id: KCH, login: 'maplehollow' }],
        sendChat: async (m) => { sent.push(m.text); return { ok: true }; }, postDiscord: async () => ({ ok: true }),
        profileOf: async () => ({ id: 7, enabled: true, ownerDiscordId: '1' }), isEcho: () => false,
        isOwnBot: (p, id, line) => b.isOwnBot(p, id, line), ignoreLogins: ['certifriedbot'], loadState: async () => null, saveState: async () => {},
    });
    const pub = (userId, login, messageId, message, channelId = CH) => ({ type: 'chat', platform: 'twitch', channelId, message, metadata: { messageId }, user: { id: userId, login, name: login, roles: [] } });
    assert.equal(await relay.onEvent(7, pub(CH, 'maplehollow_tv', 'rl-1', 'good morning chat')), 1, 'the streamer: relayed');
    await b.send({ platform: 'twitch', channelId: CH, text: 'Thanks for the follow, Wren', fallback: shared().fn });
    assert.equal(await relay.onEvent(7, pub(CH, 'maplehollow_tv', 'rl-echo', 'Thanks for the follow, Wren')), 0, 'the echo: not relayed');
    assert.equal(await relay.onEvent(7, pub('777', 'wren_bot', 'rl-2', 'beep')), 0, 'a separate bot account: not relayed');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /good morning chat/);
    assert.match(read('core/stream-bot/relay/index.js'), /ownBot = \(p, id, line\) => m\.isOwnBotSync\(p, id, line\)/);
});

test('guard 4, the AI helper: the streamer can !ask; the echo is not answered; @the streamer is not a helper name', async () => {
    const { attachAiChat } = await import('../core/stream-bot/ai-chat/index.js');
    const { b } = setup(() => json(200, { data: [{ message_id: 'ai-echo', is_sent: true }] }));
    await linkSelfTwitch(b);
    const models = []; const chatOut = [];
    const router = createAiRouter({ endpoints: [{ url: 'http://127.0.0.1:11434', model: 'qwen2.5:7b' }],
        ollama: async (ep, p) => { models.push(p.user); return 'The next stream is on Friday.'; }, gemini: async () => 'x', geminiReady: async () => false });
    const profile = { id: 7, enabled: true, ownerDiscordId: '1', settings: { aiChat: { reply: { enabled: true } } } };
    const chans = [{ platform: 'twitch', platform_user_id: CH, login: 'maplehollow_tv' }];
    const box = {
        store: { prefix: 'stream_bot_', getProfile: async () => profile, listChannels: async () => chans, setSettingsKey: async () => {} },
        feed: createFeed(), logger: null, pool: null,
        io: { channelsFor: async () => chans, sendChat: async (m) => { chatOut.push(m.text); return { ok: true }; }, streamInfo: async () => ({ live: true, category: 'Elden Ring', title: 't', startedAt: new Date().toISOString() }) },
        ingest: { internal: () => 1, allowInternal: () => {} },
        moderation: { tablesReady: true, settings: () => ({ gate: { on: false }, bans: [] }), rules: { gate: async () => ({ blocked: false }) }, store: { addLog: async () => 1 }, modFor: () => ({}) },
        youtube: { quota: { level: () => 'normal' } },
        basics: { bots: { view: async () => b.view(7) } },
    };
    box.ai = await attachAiChat(box, { router, screen: async () => ({ action: 'none' }), isOwnBot: (p, id, line) => b.isOwnBot(p, id, line),
        filtersFor: async () => [], schedule: async () => [], commands: async () => [], youtubeAllowed: false });
    const say = (userId, login, messageId, message) => box.feed.publish(7, { type: 'chat', platform: 'twitch', channelId: CH, message, user: { id: userId, login, name: login, roles: [] }, metadata: { messageId } });
    const settle = () => new Promise((r) => setTimeout(r, 40));
    say(CH, 'maplehollow_tv', 'a-1', '!ask when is the next stream?');
    await settle();
    assert.equal(models.length, 1, 'the streamer\'s question was answered');
    await b.send({ platform: 'twitch', channelId: CH, text: '!ask is this an echo?', fallback: shared().fn });
    say(CH, 'maplehollow_tv', 'ai-echo', '!ask is this an echo?');
    await settle();
    assert.equal(models.length, 1, 'the echo of a send is not a question');
    say('5550001', 'viewer1', 'a-2', '@maplehollow_tv are you there?');
    await settle();
    assert.equal(models.length, 1, 'mentioning the streamer does not call the AI helper');
});

test('link callbacks accept the channel\'s own account (Twitch and Kick), with the same scopes', async () => {
    const { ownBotCallback } = await import('../dashboard/routes/auth-twitch-streambot.js');
    const { handleKickOwnBotCallback } = await import('../dashboard/routes/studio-web-basics.js');
    const linked = [];
    const bots = { link: async (pid, platform, o) => { linked.push({ pid, platform, userId: o.userId, self: o.self, scopes: o.scopes }); } };
    const sb = { store: { ensureProfile: async () => ({ id: 7 }), listChannels: async () => [{ platform: 'twitch', platform_user_id: CH }, { platform: 'kick', platform_user_id: KCH }] } };
    const res = () => { const r = { to: null, redirect(u) { r.to = u; return r; } }; return r; };
    const req = () => ({ session: { streamBotOwnBotState: 's' }, query: { code: 'c', state: 's' }, user: { id: '100000000000000999', username: 'maple' }, isAuthenticated: () => true });
    const revoked = [];
    const http = (userId) => ({
        post: async (url, _b, o) => { if (url.includes('revoke')) { revoked.push(o); return { data: {} }; } return { data: { access_token: 'AT', refresh_token: 'RT', expires_in: 14000 } }; },
        get: async () => ({ data: { user_id: userId, login: userId === CH ? 'maplehollow_tv' : 'maple_bot', scopes: ['user:bot', 'user:read:chat', 'user:write:chat'] } }),
    });
    let r = res();
    await ownBotCallback(req(), r, { http: http(CH), getSb: async () => sb, bots });
    assert.equal(r.to, '/studio/web/commands?ok=twitch_self');
    assert.deepEqual(linked.pop(), { pid: 7, platform: 'twitch', userId: CH, self: true, scopes: 'user:bot user:read:chat user:write:chat' });
    assert.equal(revoked.length, 0, 'not revoked');
    r = res();
    await ownBotCallback(req(), r, { http: http('777'), getSb: async () => sb, bots });
    assert.equal(r.to, '/studio/web/commands?ok=twitch_bot');
    assert.equal(linked.pop().self, false);
    // Kick
    const kreq = () => ({ session: { kickOwnBotState: 's', kickOwnBotPKCE: 'v' }, query: { code: 'c', state: 's' }, user: { id: '100000000000000999' }, isAuthenticated: () => true });
    const kfetch = (userId) => async (url) => (url.includes('/oauth/token') ? json(200, { access_token: 'KAT', refresh_token: 'KRT', expires_in: 3600, scope: 'user:read chat:write' })
        : json(200, { data: [{ user_id: Number(userId), name: 'maplehollow' }] }));
    // Kick: the channel's own account stays refused (its Kick channel bot sign-in is the same Kick app and user; I3 in the report)
    r = res();
    const before = linked.length;
    await handleKickOwnBotCallback(kreq(), r, { getSb: async () => sb, fetchImpl: kfetch(KCH), bots });
    assert.equal(r.to, '/studio/web/commands?error=kick_bot_is_channel');
    assert.equal(linked.length, before, 'nothing stored');
    r = res();
    await handleKickOwnBotCallback(kreq(), r, { getSb: async () => sb, fetchImpl: kfetch('555'), bots });
    assert.equal(r.to, '/studio/web/commands?ok=kick_bot');
    assert.equal(linked.pop().userId, '555');
    // the Twitch refusal is gone, the Kick one says why; no scope list changed
    for (const f of ['dashboard/routes/auth-twitch-streambot.js', 'dashboard/routes/studio-web-basics.js', 'dashboard/public/js/studio-web/commands.js']) {
        assert.ok(!/twitch_bot_is_channel/.test(read(f)), f);
    }
    assert.match(read('dashboard/public/js/studio-web/commands.js'), /Linking your own Kick account is coming later; on Twitch you can link your own account/);
    const ba = read('core/stream-bot/channel-basics/bot-accounts.js');
    assert.match(ba, /TWITCH_BOT_SCOPES = Object\.freeze\(\['user:bot', 'user:read:chat', 'user:write:chat'\]\)/);
    assert.match(ba, /KICK_BOT_SCOPES = Object\.freeze\(\['user:read', 'chat:write'\]\)/);
});

test('the page says replies come from you; the copy no longer says the channel account is refused', () => {
    const ejs = read('dashboard/views/studio-web-commands.ejs');
    assert.match(ejs, /your channel's own account: then the replies come from you, with your name and badge and no bot badge/);
    assert.ok(!/own account is refused/.test(ejs));
    const js = read('dashboard/public/js/studio-web/commands.js');
    assert.match(js, /b\.self \? 'Posting as you \('/);
    assert.match(js, /twitch_self: /);
    assert.ok(!/kick_self: /.test(js), 'Kick self links are refused for now');
    assert.match(js, /else if \(b\.shared\) desc = /);
    assert.match(ejs, /On Kick only a separate bot account can be linked for now/);
    const guide = read('dashboard/content/guides/switch-chat-bots.js');
    assert.ok(!/own account is refused/.test(guide));
    assert.match(guide, /link your channel\\'s own Twitch account/);
});

// ── review fixes (I1-I3, M1-M7) ──

test('I1: a self-linked account posting into the profile\'s other channel: every own-bot send is noted, so that echo is dropped too', async () => {
    const CH2 = '900000003';
    const { b, db } = setup((url, body) => json(200, { data: [{ message_id: `o-${body.broadcaster_id}`, is_sent: true }] }));
    db.channels.push({ profile_id: 7, platform: 'twitch', platform_user_id: CH2, login: 'maple_alt' });
    await linkSelfTwitch(b);
    assert.equal(b.isSelf('twitch', CH), true);
    const r = await b.send({ platform: 'twitch', channelId: CH2, text: 'Welcome to the alt stream', fallback: shared().fn });
    assert.deepEqual([r.via, r.self, r.messageId], ['own', undefined, `o-${CH2}`], 'not the channel\'s own account there');
    assert.equal(b.isOwnBot('twitch', CH, lineOf(`o-${CH2}`, 'Welcome to the alt stream', CH2)), true, 'its echo in the other channel is dropped');
    assert.equal(b.isOwnBot('twitch', CH, lineOf('t-9', '!uptime', CH2)), false, 'the streamer typing there is handled');
    const v = (await b.view(7)).twitch;
    assert.deepEqual([v.self, v.shared, v.otherChannels], [true, false, ['maple_alt']]);
    assert.match(read('dashboard/public/js/studio-web/commands.js'), /it posts as ' \+ b\.login \+ ', not as that channel/);
    // a separate bot's sends are noted as well (harmless: its lines are ignored anyway)
    const x = setup(() => json(200, { data: [{ message_id: 'sep-1', is_sent: true }] }));
    await linkSeparate(x.b);
    await x.b.send({ platform: 'twitch', channelId: OTHER, text: 'hi', fallback: shared().fn });
    assert.equal(x.reg.isEcho({ platform: 'twitch', channelId: OTHER, userId: '777', messageId: 'sep-1', text: 'hi' }), true);
});

test('I2: Twitch shared chat: a copy in another channel of the session is matched by its source id or source channel', async () => {
    // after the answer: by the source message id
    const { b } = setup(() => json(200, { data: [{ message_id: 'orig-1', is_sent: true }] }));
    await linkSelfTwitch(b);
    await b.send({ platform: 'twitch', channelId: CH, text: 'GG everyone', fallback: shared().fn });
    const copy = { channelId: OTHER, messageId: 'copy-1', text: 'GG everyone', sourceMessageId: 'orig-1', sourceChannelId: CH };
    assert.equal(b.isOwnBot('twitch', CH, copy), true, 'the copy shown in the partner channel');
    assert.equal(b.isOwnBot('twitch', CH, { ...copy, messageId: 'copy-2', sourceMessageId: 'typed-1', text: 'gg everyone' }), false, 'the streamer\'s own line, shared');
    // before the answer: the copy arrives first; its source id then also drops the original in the streamer's channel
    let seen = [];
    const y = setup((url, body) => {
        seen.push(y.b.isOwnBot('twitch', CH, { channelId: OTHER, messageId: 'c-1', text: body.message, sourceMessageId: 'o-1', sourceChannelId: CH }));
        seen.push(y.b.isOwnBot('twitch', CH, { channelId: CH, messageId: 'o-1', text: body.message, sourceMessageId: 'o-1', sourceChannelId: CH }));
        return json(200, { data: [{ is_sent: true }] });
    });
    await linkSelfTwitch(y.b);
    await y.b.send({ platform: 'twitch', channelId: CH, text: 'Raid incoming', fallback: shared().fn });
    assert.deepEqual(seen, [true, true]);
    // the ids reach the guards: EventSub (ingest / relay / AI helper) and IRC (channel bot)
    const ev = normaliseTwitch('channel.chat.message', { broadcaster_user_id: OTHER, chatter_user_id: CH, chatter_user_login: 'maplehollow_tv', chatter_user_name: 'MapleHollow_TV',
        message_id: 'copy-9', message: { text: 'x' }, source_message_id: 'orig-9', source_broadcaster_user_id: CH, badges: [] }, 'channel.chat.message');
    assert.deepEqual(echoLine(ev), { channelId: OTHER, messageId: 'copy-9', text: 'x', sourceMessageId: 'orig-9', sourceChannelId: CH });
    assert.match(read('services/certifried-bot/twitch-client.js'), /sourceMessageId: tags\['source-id'\] \|\| null,\s*sourceChannelId: tags\['source-room-id'\] \|\| null,/);
    _setBotAccountsForTests(b);
    try {
        const { ignoreOwnBotLine } = await import('../services/certifried-bot/command-handler.js');
        assert.equal(ignoreOwnBotLine({ platform: 'twitch', channelId: OTHER, userId: CH, messageId: 'copy-3', message: 'GG everyone', sourceMessageId: 'orig-1', sourceChannelId: CH }), true);
    } finally { _setBotAccountsForTests(null); }
});

test('I3: removing a Twitch self link deletes the row and revokes nothing (same app and user as the Stream bot grant)', () => {
    const src = read('dashboard/routes/studio-web-basics.js');
    const un = src.slice(src.indexOf("router.post('/stream/bot/api/basics/bots/:platform/unlink'"), src.indexOf('// ── automatic ads ──'));
    assert.match(un, /const ownAccount = !!\(before && \(before\.self \|\| before\.shared\)\);\s*const token = ownAccount \? null : await b\.tokenFor\(profile\.id, platform\)/);
    assert.ok(un.indexOf('ownAccount ? null') < un.indexOf('oauth2/revoke'), 'decided before any revoke');
});

test('M1: an echo is marked once before the feed sees it; a timer\'s "!gif" echo plays nothing, the streamer\'s own !gif does', async () => {
    const { attachMedia } = await import('../core/stream-bot/media/index.js');
    const { b } = setup(() => json(200, { data: [{ message_id: 'timer-echo', is_sent: true }] }));
    await linkSelfTwitch(b);
    const giphy = []; const published = [];
    const profile = { id: 7, enabled: true, ownerDiscordId: '1', settings: { media: { gif: { enabled: true, who: 'everyone', userCooldownSec: 0, cooldownSec: 0 } } } };
    const chans = [{ platform: 'twitch', platform_user_id: CH, login: 'maplehollow_tv' }];
    const entries = [{ overlay: { id: 101, profileId: 7, type: 'gif', config: {} }, clients: new Set([{}]) }];
    const box = {
        store: { prefix: 'stream_bot_', getProfile: async () => profile, listChannels: async () => chans, profilesForChannel: async () => [{ profileId: 7 }],
            getTwitchGrant: async () => null, setSettingsKey: async () => {}, getAutomation: async () => null, insertEvent: async () => 1 },
        feed: createFeed(), logger: null, pool: null,
        io: { channelsFor: async () => chans, sendChat: async () => ({ ok: true }), streamInfo: async () => ({ live: true }) },
        ingest: { internal: () => 1, allowInternal: () => {} }, engine: { runAutomation: async () => ({}) }, helix: {},
        overlays: { service: { use(pl) { pl.bind({ forProfile: () => entries, all: () => entries, sendAll: () => 1, entry: () => entries[0] }); return pl; }, status: () => ({}) }, emotes: null },
    };
    box.media = await attachMedia(box, { fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }), appToken: async () => 't', lookupUser: async () => null, catalog: null,
        gifs: { available: () => true, find: async (w) => { giphy.push(w); return { id: 'AbC', file: '200.webp', title: 'x' }; } },
        steam: { available: () => false }, weather: { current: async () => ({}), geocode: async () => [] }, wait: async () => {} });
    const pub = box.feed.publish.bind(box.feed);
    box.feed.publish = (pid, ev) => { published.push(ev); pub(pid, ev); };
    const ingest = createIngest({ store: box.store, engine: { handleEvent: async () => {} }, feed: box.feed, isOwnBot: (p, id, line) => b.isOwnBot(p, id, line) });
    const chat = (messageId, text) => ({ broadcaster_user_id: CH, chatter_user_id: CH, chatter_user_login: 'maplehollow_tv', chatter_user_name: 'MapleHollow_TV', message_id: messageId, message: { text }, badges: [{ set_id: 'broadcaster' }] });
    await b.send({ platform: 'twitch', channelId: CH, text: '!gif party', fallback: shared().fn });   // a timer posting as the streamer
    await ingest.twitch('channel.chat.message', chat('timer-echo', '!gif party'), 'channel.chat.message');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(giphy.length, 0, 'the echo is not a !gif');
    assert.equal(published[0].metadata.echo, true, 'still published (chat overlay, live feed), marked');
    await ingest.twitch('channel.chat.message', chat('typed-gif', '!gif party'), 'channel.chat.message');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(giphy, ['party'], 'the streamer typing it works');
    assert.ok(!published[1].metadata.echo);
    for (const f of ['core/stream-bot/tts/index.js', 'core/stream-bot/effects/index.js', 'core/stream-bot/economy/index.js', 'core/stream-bot/extras/index.js',
        'core/stream-bot/viewers/index.js', 'core/stream-bot/control/index.js', 'core/stream-bot/channel-basics/first-wave.js', 'core/stream-bot/channel-basics/auto-shoutouts.js',
        'core/stream-bot/ai-chat/index.js', 'core/stream-bot/relay/index.js']) assert.match(read(f), /metadata\?\.echo === true/, f);
});

test('M2: the "Say as you" automation step notes its echo; the Live page box does not (M3, both platforms)', async () => {
    let t = 0;
    const reg = createSelfEcho({ now: () => t });
    const helix = { sayAsBroadcaster: async (pid, m) => ({ message: m, id: 'say-1' }) };
    const say = (actions) => actions.run({ type: 'stream.say', text: '!lurk is on' }, { profile: { id: 7 }, ev: null, render: async (x) => x, dryRun: false, channels: [{ platform: 'twitch', platform_user_id: CH, login: 'maplehollow_tv' }] });
    // with a Twitch self link: its echo is noted
    assert.equal((await say(createStreamActions({ helix, kick: {}, sendChat: async () => ({ ok: true }), echoes: reg, isSelfLinked: (p, id) => p === 'twitch' && id === CH }))).status, 'ok');
    assert.equal(reg.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'say-1', text: '!lurk is on' }), true);
    assert.equal(reg.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'say-2', text: '!lurk is on' }), false);
    // without one: exactly as before, nothing is noted (the line is handled like anything the streamer types)
    const reg2 = createSelfEcho({ now: () => t });
    assert.equal((await say(createStreamActions({ helix, kick: {}, sendChat: async () => ({ ok: true }), echoes: reg2, isSelfLinked: () => false }))).status, 'ok');
    assert.equal(reg2.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'say-1', text: '!lurk is on' }), false);
    assert.deepEqual(reg2.size(), { pending: 0, ids: 0 });
    // the default asks the loaded account lists
    const { b: sb2 } = setup();
    _setBotAccountsForTests(sb2);
    try {
        const reg3 = createSelfEcho({ now: () => t });
        await say(createStreamActions({ helix, kick: {}, sendChat: async () => ({ ok: true }), echoes: reg3 }));
        assert.equal(reg3.size().ids, 0, 'not linked: nothing noted');
        await linkSelfTwitch(sb2);
        await say(createStreamActions({ helix, kick: {}, sendChat: async () => ({ ok: true }), echoes: reg3 }));
        assert.equal(reg3.size().ids, 1, 'self-linked: noted');
    } finally { _setBotAccountsForTests(null); }
    // Live page box (typed: true): no echo record, even through an own bot account; a timer through the same path is recorded
    const { b, reg: kreg } = setup(() => json(200, { data: { is_sent: true, message_id: 'kb-1' } }));
    await b.link(7, 'kick', { userId: '555', login: 'maple_kick_bot', accessToken: 'KAT', refreshToken: 'KRT', expiresAt: EXP });
    const io = wrapSendChatWithOwnBot({ sendChat: async () => ({ ok: true }) }, { bots: b, ingest: { noteSent: () => {} } });
    const tools = createLiveTools({ store: { listChannels: async () => [{ platform: 'kick', platform_user_id: KCH, login: 'maplehollow' }] }, helix: {}, kick: {}, sendChat: (m) => io.sendChat(m) });
    await tools.say({ id: 7 }, { platform: 'kick', text: '!uptime' });
    assert.equal(kreg.size().ids, 0, 'the streamer\'s typed line is not an echo');
    await io.sendChat({ profileId: 7, platform: 'kick', channelId: KCH, text: 'Follow the socials' });
    assert.equal(kreg.size().ids, 1);
    assert.match(read('core/stream-bot/live-tools.js'), /text: msg, typed: true \}\)/);
});

test('M4: the registry prunes at most once a second and evicts the oldest ids, never all of them', () => {
    let t = 0;
    const r = createSelfEcho({ now: () => t, maxIds: 3 });
    for (const id of ['a', 'b', 'c', 'd']) { const ref = r.expect('twitch', CH, CH, id); r.sent(ref, 'twitch', id); }
    assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'a', text: 'a' }), false, 'the oldest went');
    for (const id of ['b', 'c', 'd']) assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: id, text: id }), true, id);
    assert.equal(r.size().ids, 3);
    r.expect('twitch', CH, CH, 'old words');
    t += 15_500;
    assert.equal(r.isEcho({ platform: 'twitch', channelId: CH, userId: CH, messageId: 'z', text: 'old words' }), false, 'an expired record never counts, pruned or not');
});

test('M5: self-ness is derived on every reload, so linking the account before its channel works; channel link and unlink reload', async () => {
    const { b, db } = setup();
    await b.link(7, 'twitch', { userId: '555', login: 'maple_second', accessToken: 'AT', refreshToken: 'RT', expiresAt: EXP, self: true });
    assert.equal(b.isOwnBot('twitch', '555'), true, 'no channel yet: a separate account (the caller\'s hint does not decide)');
    _setBotAccountsForTests(b);
    try {
        db.channels.push({ profile_id: 7, platform: 'twitch', platform_user_id: '555', login: 'maple_second' });
        await reloadBotAccounts();
        assert.equal(b.isOwnBot('twitch', '555'), false);
        assert.equal(b.isSelf('twitch', '555'), true);
    } finally { _setBotAccountsForTests(null); }
    const store = read('core/stream-bot/store.js');
    assert.match(store, /channelsChanged = \(\) => \{ import\('\.\/channel-basics\/bot-accounts\.js'\)\.then\(\(m\) => m\.reloadBotAccounts\(\)\)/);
    assert.equal((store.match(/channelsChanged\(\);/g) || []).length, 2, 'link and unlink');
    const route = read('dashboard/routes/stream-bot.js');
    assert.match(route, /for \(let attempt = 1; attempt <= 2; attempt\+\+\)/);
    assert.match(route, /res\.json\(\{ ok: true, \.\.\.\(warning \? \{ warning \} : \{\}\) \}\)/);
    assert.match(read('dashboard/public/js/stream-bot.js'), /warn=own_account_kept/);
    const { connectionNotice } = await import('../dashboard/services/stream-bot-view.js');
    assert.match(connectionNotice({ warn: 'own_account_kept' }).text, /still linked as your own bot account/);
});

test('M7: the AI helper forgets its cached names when the account lists reload', async () => {
    const { attachAiChat } = await import('../core/stream-bot/ai-chat/index.js');
    const models = [];
    const router = createAiRouter({ endpoints: [{ url: 'http://127.0.0.1:11434', model: 'qwen2.5:7b' }], ollama: async (ep, p) => { models.push(p.user); return 'Friday.'; }, gemini: async () => 'x', geminiReady: async () => false });
    const profile = { id: 7, enabled: true, ownerDiscordId: '1', settings: { aiChat: { reply: { enabled: true } } } };
    const chans = [{ platform: 'twitch', platform_user_id: CH, login: 'maplehollow_tv' }];
    let view = { twitch: { login: 'maple_helper', self: false }, kick: null };
    let listener = null;
    const box = {
        store: { prefix: 'stream_bot_', getProfile: async () => profile, listChannels: async () => chans, setSettingsKey: async () => {} },
        feed: createFeed(), logger: null, pool: null,
        io: { channelsFor: async () => chans, sendChat: async () => ({ ok: true }), streamInfo: async () => ({ live: true }) },
        ingest: { internal: () => 1, allowInternal: () => {} },
        moderation: { tablesReady: true, settings: () => ({ gate: { on: false }, bans: [] }), rules: { gate: async () => ({ blocked: false }) }, store: { addLog: async () => 1 }, modFor: () => ({}) },
        youtube: { quota: { level: () => 'normal' } }, basics: { bots: { view: async () => view } },
    };
    box.ai = await attachAiChat(box, { router, screen: async () => ({ action: 'none' }), isOwnBot: () => false, onBotAccountsReload: (fn) => { listener = fn; },
        filtersFor: async () => [], schedule: async () => [], commands: async () => [], youtubeAllowed: false });
    const say = (login, id, message) => box.feed.publish(7, { type: 'chat', platform: 'twitch', channelId: CH, message, user: { id: `u-${login}`, login, name: login, roles: [] }, metadata: { messageId: id } });
    const settle = () => new Promise((r) => setTimeout(r, 40));
    say('viewer1', 'n-1', '@maple_helper when is the stream?');
    await settle();
    assert.equal(models.length, 1, 'a separate bot account\'s name is a helper name');
    view = { twitch: { login: 'maple_helper', self: true }, kick: null };
    assert.equal(typeof listener, 'function');
    listener();
    say('viewer2', 'n-2', '@maple_helper when is the stream?');
    await settle();
    assert.equal(models.length, 1, 'after the reload it is the streamer\'s own account: not a helper name');
});

test('Kick self link in reverse order (own-bot account linked before that Kick channel): never sent with, chat not ignored, page says refused', async () => {
    const { b, db, calls } = setup(() => json(200, { data: { is_sent: true, message_id: 'k-1' } }));
    const kickCh = db.channels.findIndex((c) => c.platform === 'kick');
    const [kickRow] = db.channels.splice(kickCh, 1);   // the Kick channel is not linked yet
    await linkSeparate(b);   // someone else's bot, so the account list is not empty
    await b.link(7, 'kick', { userId: KCH, login: 'maplehollow', accessToken: 'KAT', refreshToken: 'KRT', expiresAt: EXP });
    assert.equal(b.isOwnBot('kick', KCH), true, 'before the channel: a separate account');
    db.channels.push(kickRow);   // now the Kick channel is linked (store.js reloads every process)
    await b.load();
    assert.equal(b.isOwnBot('kick', KCH, lineOf('k-2', '!uptime', KCH)), false, 'the streamer\'s Kick chat is not ignored');
    assert.equal(b.isOwnBot('kick', KCH), false);
    assert.equal(b.isSelf('kick', KCH), false);
    b._forget();
    const s = shared();
    const r = await b.send({ platform: 'kick', channelId: KCH, text: 'Next stream: Friday', fallback: s.fn });
    assert.equal(r.via, 'shared', 'CertiFried\'s bot posts instead');
    assert.match(r.ownError, /your Kick channel's own account; linking it is coming later/);
    assert.equal(calls.filter((c) => c.url.includes('api.kick.com')).length, 0, 'never posted as the streamer');
    const v = (await b.view(7)).kick;
    assert.deepEqual([v.refused, v.self, v.shared], ['kick_bot_is_channel', false, false]);
    assert.match(read('dashboard/public/js/studio-web/commands.js'), /b\.refused === 'kick_bot_is_channel'\) desc = 'This is your Kick channel\\'s own account; linking it is coming later\. Remove it and link a separate bot account/);
    assert.match(read('core/stream-bot/ai-chat/index.js'), /!v\[p\]\.self && !v\[p\]\.refused/);
});
