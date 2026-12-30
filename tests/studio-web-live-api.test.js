import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { createLiveRouter } from '../dashboard/routes/stream-bot-live.js';
import { summarise, SESSION_TYPES } from '../core/stream-bot/session.js';
import { MOD_RECONNECT } from '../core/stream-bot/live-tools.js';

/*
 * Studio Web hub, Phase 2.2 (2026-11-22): the session routes the Activity and chat page uses (dashboard/routes/stream-bot-live.js),
 * against a fake stream bot (no database, no Twitch or Kick call):
 *   GET  /stream/bot/api/chat/panel      platforms and moderation abilities; Reconnect Twitch when the grant lacks them
 *   POST /stream/bot/api/chat/say        validation, the streamer's own linked channel only, rate limit
 *   POST /stream/bot/api/chat/moderate   delete / timeout / ban through the same live tools as the OBS dock; never yourself
 *   POST /stream/bot/api/events/replay   only an event in your own log, never a chat line, and the reason when nothing showed
 *   GET  /stream/bot/api/session         this stream's counts and top supporters (core/stream-bot/session.js)
 * Every route answers 401 without a session.
 */
const OWNER = '100000000000000777';
function fakeSb({ grantScopes = ['moderator:manage:chat_messages', 'moderator:manage:banned_users', 'user:write:chat'], events = {}, replay } = {}) {
    const calls = [];
    const profile = { id: 7, ownerDiscordId: OWNER, storeChat: true };
    const store = {
        ensureProfile: async () => profile,
        listChannels: async (pid) => (pid === 7 ? [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }, { platform: 'kick', platform_user_id: '555', login: 'maplehollow' }] : []),
        getTwitchGrant: async () => (grantScopes ? { status: 'active', scopes: grantScopes } : null),
        getEvent: async (pid, id) => (pid === 7 ? events[id] || null : null),
        listEvents: async (pid, { type } = {}) => (type === 'stream.offline' ? (events.offline ? [events.offline] : []) : []),
    };
    const helix = {
        sayAsBroadcaster: async (pid, msg) => { calls.push(['say', pid, msg]); },
        deleteChat: async (pid, id) => { calls.push(['delete', pid, id]); },
        banUser: async (pid, o) => { calls.push(['ban', pid, o]); },
    };
    const kick = { deleteMessage: async (c, id) => calls.push(['kdelete', c, id]), ban: async (c, u, o) => calls.push(['kban', c, u, o]) };
    const start = new Date(Date.now() - 3600_000);
    const overlays = {
        service: { replayAlert: replay || (async (pid, ev) => { calls.push(['replay', pid, ev.id]); return { sent: 1 }; }) },
        ostore: {
            lastStreamStart: async () => start,
            eventsSince: async (pid, since, types) => { calls.push(['since', pid, types.length]); return [
                { type: 'follow', name: 'Wren' }, { type: 'tip', name: 'Hazel', amount: 5, currency: 'USD' }, { type: 'cheer', name: 'MapleFan_88', amount: 500 },
            ]; },
        },
    };
    return { sb: { store, helix, kick, overlays, streamInfo: null, io: { sendChat: async (m) => { calls.push(['kicksay', m.text]); return { ok: true }; } } }, calls, start };
}
function app(fake, user = { id: OWNER, username: 'juniper' }, limits = {}) {
    const a = express();
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; next(); });
    a.use('/', createLiveRouter({ getSb: async () => fake.sb, limits }));
    return a;
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* not JSON */ } resolve({ status: res.statusCode, body: j }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}

test('every new route needs a session', async () => {
    const a = app(fakeSb(), null);
    for (const [m, u] of [['GET', '/stream/bot/api/chat/panel'], ['POST', '/stream/bot/api/chat/say'], ['POST', '/stream/bot/api/chat/moderate'], ['POST', '/stream/bot/api/events/replay'], ['GET', '/stream/bot/api/session']]) {
        const r = await req(a, m, u, m === 'POST' ? {} : undefined);
        assert.equal(r.status, 401, `${m} ${u}`);
    }
});

test('chat panel: linked platforms and what the grant allows; without moderation scopes it says Reconnect Twitch', async () => {
    const r = await req(app(fakeSb()), 'GET', '/stream/bot/api/chat/panel');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.platforms, ['twitch', 'kick']);
    assert.deepEqual(r.body.mod, { delete: true, ban: true, connected: true });
    assert.equal(r.body.storeChat, true);
    const none = await req(app(fakeSb({ grantScopes: null })), 'GET', '/stream/bot/api/chat/panel');
    assert.deepEqual(none.body.mod, { delete: false, ban: false, connected: false });
    assert.equal(none.body.reconnect, MOD_RECONNECT);
});

test('send chat: as the streamer on their own channel, validated, rate limited per user', async () => {
    const f = fakeSb();
    const a = app(f, undefined, { chat: 2 });
    assert.equal((await req(a, 'POST', '/stream/bot/api/chat/say', { platform: 'twitch', text: 'hello chat' })).status, 200);
    assert.deepEqual(f.calls.find((c) => c[0] === 'say'), ['say', 7, 'hello chat']);
    const empty = await req(a, 'POST', '/stream/bot/api/chat/say', { platform: 'twitch', text: '   ' });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error, 'empty');
    const limited = await req(a, 'POST', '/stream/bot/api/chat/say', { platform: 'kick', text: 'third' });
    assert.equal(limited.status, 429, 'the third in a minute is refused');
    const yt = await req(app(fakeSb()), 'POST', '/stream/bot/api/chat/say', { platform: 'youtube', text: 'hi' });
    assert.equal(yt.status, 400);
    assert.equal(yt.body.error, 'bad_platform');
    const long = await req(app(fakeSb()), 'POST', '/stream/bot/api/chat/say', { platform: 'twitch', text: 'x'.repeat(501) });
    assert.equal(long.body.error, 'too_long');
});

test('moderation: delete, timeout and ban through the live tools; never yourself; bad input refused', async () => {
    const f = fakeSb();
    const a = app(f);
    assert.equal((await req(a, 'POST', '/stream/bot/api/chat/moderate', { platform: 'twitch', action: 'delete', messageId: 'abc-123' })).status, 200);
    assert.equal((await req(a, 'POST', '/stream/bot/api/chat/moderate', { platform: 'twitch', action: 'timeout', userId: '4242', seconds: 600 })).status, 200);
    assert.equal((await req(a, 'POST', '/stream/bot/api/chat/moderate', { platform: 'kick', action: 'ban', userId: '99' })).status, 200);
    assert.deepEqual(f.calls.filter((c) => ['delete', 'ban', 'kban'].includes(c[0])).map((c) => c[0]), ['delete', 'ban', 'kban']);
    assert.equal(f.calls.find((c) => c[0] === 'ban')[2].seconds, 600);
    const self = await req(a, 'POST', '/stream/bot/api/chat/moderate', { platform: 'twitch', action: 'ban', userId: '900000001' });
    assert.equal(self.status, 400);
    assert.equal(self.body.error, 'self');
    assert.equal((await req(a, 'POST', '/stream/bot/api/chat/moderate', { platform: 'twitch', action: 'nuke', userId: '1' })).body.error, 'bad_action');
    assert.equal((await req(a, 'POST', '/stream/bot/api/chat/moderate', { platform: 'twitch', action: 'timeout', userId: '1', seconds: 99_999_999 })).body.error, 'bad_duration');
});

test('replay: only an event from your own log, never a chat line, and why nothing showed', async () => {
    const events = { 5: { id: 5, type: 'cheer', platform: 'twitch', amount: 100 }, 6: { id: 6, type: 'chat', platform: 'twitch' } };
    const f = fakeSb({ events });
    const a = app(f);
    const ok = await req(a, 'POST', '/stream/bot/api/events/replay', { id: 5 });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.sent, 1);
    assert.deepEqual(f.calls.find((c) => c[0] === 'replay'), ['replay', 7, 5]);
    assert.equal((await req(a, 'POST', '/stream/bot/api/events/replay', { id: 6 })).body.error, 'not_alert');
    assert.equal((await req(a, 'POST', '/stream/bot/api/events/replay', { id: 404 })).status, 404);
    assert.equal((await req(a, 'POST', '/stream/bot/api/events/replay', { id: 'x; drop' })).status, 404);
    const closed = await req(app(fakeSb({ events, replay: async () => ({ sent: 0, reason: 'not_open' }) })), 'POST', '/stream/bot/api/events/replay', { id: 5 });
    assert.equal(closed.body.sent, 0);
    assert.match(closed.body.message, /No alert box is open/);
});

test('session: this stream\'s numbers, the same ones as in {session.*}; before the first stream the last 12 hours', async () => {
    const f = fakeSb();
    f.sb.numbers = { of: async (pid) => ({ live: true, start: f.start.getTime(), end: null, minutes: 95, newChatters: 4, viewers: { max: 40, avg: 21.4 }, pid,
        sum: summarise([{ type: 'follow', name: 'Wren' }, { type: 'tip', name: 'Hazel', amount: 5, currency: 'USD' }], { since: f.start }) }) };
    const r = await req(app(f), 'GET', '/stream/bot/api/session');
    assert.deepEqual([r.status, r.body.live, r.body.streamStart, r.body.minutes, r.body.newChatters, r.body.viewers.max], [200, true, f.start.toISOString(), 95, 4, 40]);
    assert.deepEqual([r.body.counts.followers, r.body.tips, r.body.top.tipper], [1, [{ currency: 'USD', total: 5 }], { name: 'Hazel', amount: 5, currency: 'USD' }]);
    const none = fakeSb();
    none.sb.numbers = { of: async () => null };
    const first = await req(app(none), 'GET', '/stream/bot/api/session');
    assert.deepEqual([first.body.live, first.body.streamStart, first.body.counts.bits], [false, null, 500]);
    assert.deepEqual(none.calls.find((c) => c[0] === 'since'), ['since', 7, SESSION_TYPES.length]);
});

test('summarise: subs count gifts once, cheers once, tips per currency, YouTube memberships, top supporters', () => {
    const s = summarise([
        { type: 'follow', name: 'A' }, { type: 'follow', name: 'B' },
        { type: 'sub', name: 'C', metadata: {} }, { type: 'sub', name: 'D', metadata: { isGift: true } }, { type: 'resub', name: 'E' },
        { type: 'gift_sub', name: 'F', amount: 5 }, { type: 'gift_sub', name: 'G', amount: 2 },
        { type: 'cheer', name: 'H', amount: 100 }, { type: 'bits.used', name: 'H', amount: 100, metadata: { kind: 'cheer' } }, { type: 'bits.used', name: 'I', amount: 50, metadata: { kind: 'power_up' } },
        { type: 'tip', name: 'J', amount: 10, currency: 'USD' }, { type: 'tip', name: 'K', amount: 3, currency: 'USD' }, { type: 'tip', name: 'L', amount: 20, currency: 'EUR' }, { type: 'tip', name: 'M', amount: 15, currency: 'USD' },
        { type: 'raid', name: 'N', amount: 42 }, { type: 'redemption', name: 'O' }, { type: 'kicks.gifted', name: 'P', amount: 100 },
        { type: 'membership', name: 'Q', metadata: { kind: 'new' } }, { type: 'membership', name: 'R', metadata: { kind: 'milestone' } },
        null, { type: 'unknown' },
    ], { since: '2026-11-22T10:00:00Z' });
    assert.equal(s.since, '2026-11-22T10:00:00.000Z');
    assert.deepEqual(s.counts, { followers: 2, subs: 9, gifted: 7, bits: 150, raids: 1, raiders: 42, redemptions: 1, kicks: 100, members: 1 });
    assert.deepEqual(s.tips, [{ currency: 'USD', total: 28 }, { currency: 'EUR', total: 20 }]);
    assert.deepEqual(s.top, { tipper: { name: 'M', amount: 15, currency: 'USD' }, cheerer: { name: 'H', bits: 100 }, gifter: { name: 'F', count: 5 } });
    assert.deepEqual(summarise([]).top, { tipper: null, cheerer: null, gifter: null });
});
