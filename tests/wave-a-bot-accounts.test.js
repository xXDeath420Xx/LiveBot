import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBotAccounts, TWITCH_BOT_SCOPES, KICK_BOT_SCOPES } from '../core/stream-bot/channel-basics/bot-accounts.js';
import { FORBIDDEN_SCOPES } from '../core/stream-bot/scopes.js';

/*
 * Wave A own bot accounts (core/stream-bot/channel-basics/bot-accounts.js) with a fake table and a fake fetch: no Twitch, no Kick, no chat.
 *   - no own bot: the shared CertiFried bot sends (fallback), and no Twitch call is made
 *   - linked: Twitch POST /helix/chat/messages with sender_id = the bot, Kick POST /public/v1/chat type 'user'
 *   - a 401 refreshes once and retries; a refused refresh marks it needs_reauth and the shared bot sends from then on
 *   - a dropped message or a 5xx falls back for that message only; a 403 (banned) marks it broken
 *   - tokens are stored encrypted and never in view(); the bot's own chat lines are recognised (loop guard)
 */
const enc = { encrypt: (s) => ({ v: Buffer.from(s).toString('base64') }), decrypt: (o) => Buffer.from(o.v, 'base64').toString() };
function fakeDb() {
    const rows = [];
    const channels = [{ profile_id: 7, platform: 'twitch', platform_user_id: '900000001' }, { profile_id: 7, platform: 'kick', platform_user_id: '4242' }];
    let id = 0;
    return {
        rows,
        query: async (sql, p = []) => {
            if (/^SELECT 1 FROM/.test(sql)) return [[]];
            if (/^SELECT platform, bot_user_id FROM/.test(sql)) return [rows.map((r) => ({ platform: r.platform, bot_user_id: r.bot_user_id }))];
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
            if (/^UPDATE `stream_bot_bot_accounts` SET access_token/.test(sql)) { const r = rows.find((x) => x.id === p[3]); Object.assign(r, { access_token: p[0], refresh_token: p[1], expires_at: p[2] }); return [{}]; }
            if (/^UPDATE `stream_bot_bot_accounts` SET last_used_at/.test(sql)) return [{}];
            if (/^SELECT platform, bot_user_id, bot_login, status/.test(sql)) return [rows.filter((r) => r.profile_id === p[0])];
            if (/^DELETE FROM `stream_bot_bot_accounts` WHERE profile_id = \? AND platform = \?/.test(sql)) { const i = rows.findIndex((r) => r.profile_id === p[0] && r.platform === p[1]); if (i >= 0) rows.splice(i, 1); return [{ affectedRows: i >= 0 ? 1 : 0 }]; }
            throw new Error(`unexpected SQL ${sql.slice(0, 60)}`);
        },
    };
}
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function setup(responder) {
    let t = Date.parse('2026-11-23T12:00:00Z');
    const db = fakeDb();
    const calls = [];
    const fetchImpl = async (url, o) => { calls.push({ url, body: o?.body, auth: o?.headers?.Authorization }); return responder(url, o, calls); };
    const b = createBotAccounts({ db, encryption: enc, fetchImpl, now: () => t, twitchClient: { id: 'cid', secret: 's' }, kickClient: { id: 'kid', secret: 'ks' } });
    return { b, db, calls, tick: (ms) => { t += ms; } };
}
const shared = () => { const sent = []; return { sent, fn: async (m) => { sent.push(m); return { ok: true }; } }; };

test('scopes: the bot accounts ask only for chat and bot scopes', () => {
    assert.deepEqual([...TWITCH_BOT_SCOPES].sort(), ['user:bot', 'user:read:chat', 'user:write:chat']);
    assert.deepEqual([...KICK_BOT_SCOPES].sort(), ['chat:write', 'user:read']);
    for (const s of FORBIDDEN_SCOPES) assert.ok(!TWITCH_BOT_SCOPES.includes(s));
});

test('no own bot: the shared bot sends and nothing calls Twitch', async () => {
    const { b, calls } = setup(() => json(500, {}));
    await b.load();
    const s = shared();
    const r = await b.send({ platform: 'twitch', channelId: '900000001', text: 'hello', fallback: s.fn });
    assert.deepEqual([r.ok, r.via], [true, 'shared']);
    assert.deepEqual(s.sent, ['hello']);
    assert.equal(calls.length, 0);
});

test('linked Twitch bot: sends as the bot; tokens encrypted; view has no tokens; loop guard knows its id', async () => {
    const { b, db, calls } = setup((url) => (url.includes('/helix/chat/messages') ? json(200, { data: [{ message_id: 'm1', is_sent: true }] }) : json(500, {})));
    await b.link(7, 'twitch', { userId: '777', login: 'maple_bot', accessToken: 'AT-1', refreshToken: 'RT-1', expiresAt: new Date(Date.parse('2026-11-23T16:00:00Z')), scopes: 'user:bot user:write:chat' });
    assert.ok(!JSON.stringify(db.rows).includes('AT-1'), 'stored encrypted');
    const s = shared();
    const r = await b.send({ platform: 'twitch', channelId: '900000001', text: 'Commands: !lurk', fallback: s.fn });
    assert.deepEqual([r.ok, r.via], [true, 'own']);
    assert.equal(s.sent.length, 0);
    assert.equal(calls[0].url, 'https://api.twitch.tv/helix/chat/messages');
    assert.deepEqual(JSON.parse(calls[0].body), { broadcaster_id: '900000001', sender_id: '777', message: 'Commands: !lurk' });
    assert.equal(calls[0].auth, 'Bearer AT-1');
    const v = await b.view(7);
    assert.equal(v.twitch.login, 'maple_bot');
    assert.ok(!JSON.stringify(v).includes('AT-1') && !JSON.stringify(v).includes('RT-1'));
    assert.equal(b.isOwnBot('twitch', '777'), true);
    assert.equal(b.isOwnBot('twitch', '900000001'), false);
    const other = await b.send({ platform: 'twitch', channelId: '123', text: 'x', fallback: s.fn });
    assert.equal(other.via, 'shared', 'another channel has no own bot');
});

test('a 401 refreshes once; a refused refresh marks it needs_reauth and the shared bot sends from then on', async () => {
    let chat401 = true;
    const { b, db, calls } = setup((url) => {
        if (url.includes('/helix/chat/messages')) return chat401 ? json(401, { message: 'Invalid OAuth token' }) : json(200, { data: [{ is_sent: true }] });
        if (url.includes('id.twitch.tv/oauth2/token')) return json(200, { access_token: 'AT-2', refresh_token: 'RT-2', expires_in: 14000 });
        return json(500, {});
    });
    await b.link(7, 'twitch', { userId: '777', login: 'maple_bot', accessToken: 'AT-1', refreshToken: 'RT-1', expiresAt: new Date(Date.parse('2026-11-23T16:00:00Z')) });
    const s = shared();
    chat401 = true;
    let n = 0;
    const r1 = await b.send({ platform: 'twitch', channelId: '900000001', text: 'a', fallback: async (m) => { n++; chat401 = false; return s.fn(m); } });
    assert.equal(calls.filter((c) => c.url.includes('oauth2/token')).length, 1, 'refreshed once');
    assert.equal(r1.via, 'shared', 'still 401 after the refresh: the shared bot sent it');
    assert.equal(n, 1);
    assert.equal(db.rows[0].status, 'needs_reauth');
    const r2 = await b.send({ platform: 'twitch', channelId: '900000001', text: 'b', fallback: s.fn });
    assert.equal(r2.via, 'shared');
    assert.match(r2.ownError || '', /link it again/);
    // a refresh that Twitch refuses also marks it
    const x = setup((url) => (url.includes('oauth2/token') ? json(400, { message: 'Invalid refresh token' }) : json(200, {})));
    await x.b.link(7, 'twitch', { userId: '777', login: 'b', accessToken: 'AT', refreshToken: 'RT', expiresAt: new Date(0) });
    const r3 = await x.b.send({ platform: 'twitch', channelId: '900000001', text: 'c', fallback: shared().fn });
    assert.equal(r3.via, 'shared');
    assert.equal(x.db.rows[0].status, 'needs_reauth');
});

test('a dropped message or a Twitch error falls back for that message only; a ban (403) marks it broken', async () => {
    let mode = 'drop';
    const { b, db } = setup((url) => {
        if (mode === 'drop') return json(200, { data: [{ is_sent: false, drop_reason: { message: 'Your message is being checked by mods' } }] });
        if (mode === '500') return json(503, {});
        if (mode === '403') return json(403, { message: 'banned' });
        return json(200, { data: [{ is_sent: true }] });
    });
    await b.link(7, 'twitch', { userId: '777', login: 'maple_bot', accessToken: 'AT', refreshToken: 'RT', expiresAt: new Date(Date.parse('2026-11-23T16:00:00Z')) });
    const s = shared();
    assert.equal((await b.send({ platform: 'twitch', channelId: '900000001', text: 'a', fallback: s.fn })).via, 'shared');
    assert.equal(db.rows[0].status, 'active', 'a dropped message is not broken');
    assert.match(db.rows[0].last_error, /checked by mods/);
    mode = '500';
    assert.equal((await b.send({ platform: 'twitch', channelId: '900000001', text: 'b', fallback: s.fn })).via, 'shared');
    mode = 'ok';
    assert.equal((await b.send({ platform: 'twitch', channelId: '900000001', text: 'c', fallback: s.fn })).via, 'own');
    assert.equal(db.rows[0].last_error, null, 'a good send clears the last error');
    mode = '403';
    await b.send({ platform: 'twitch', channelId: '900000001', text: 'd', fallback: s.fn });
    assert.equal(db.rows[0].status, 'needs_reauth');
    assert.deepEqual(s.sent, ['a', 'b', 'd']);
});

test('Kick: sends as the bot user to the streamer\'s channel; unlink goes back to the shared bot', async () => {
    const { b, calls } = setup((url) => (url === 'https://api.kick.com/public/v1/chat' ? json(200, { data: { is_sent: true, message_id: 'x' } }) : json(500, {})));
    await b.link(7, 'kick', { userId: '555', login: 'maplebot', accessToken: 'KAT', refreshToken: 'KRT', expiresAt: new Date(Date.parse('2026-11-23T16:00:00Z')) });
    const s = shared();
    assert.equal((await b.send({ platform: 'kick', channelId: '4242', text: 'hi', fallback: s.fn })).via, 'own');
    assert.deepEqual(JSON.parse(calls[0].body), { broadcaster_user_id: 4242, content: 'hi', type: 'user' });
    assert.equal(await b.unlink(7, 'kick'), true);
    assert.equal((await b.send({ platform: 'kick', channelId: '4242', text: 'hi', fallback: s.fn })).via, 'shared');
    assert.equal(b.isOwnBot('kick', '555'), false);
});

test('no fallback and no own bot: says so instead of pretending', async () => {
    const { b } = setup(() => json(500, {}));
    const r = await b.send({ platform: 'twitch', channelId: '900000001', text: 'x' });
    assert.deepEqual([r.ok, r.via], [false, 'none']);
});
