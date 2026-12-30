import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createLiveTools, ToolError } from '../core/stream-bot/live-tools.js';
import { createYouTubeService } from '../core/stream-bot/youtube/service.js';
import { QUOTA_COST } from '../core/stream-bot/youtube/config.js';
import { newDockKey, DOCK_CHAT } from '../core/stream-bot/dock.js';
import { createDockRouter } from '../dashboard/routes/stream-bot-dock.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { openPage, renderPage, ROOT } from './fixtures/page-script.js';

/*
 * SBOT-47: answering and moderating YouTube chat on the live page and in the OBS chat dock, with what it costs of YouTube's daily
 * allowance, and tips in every currency on the live page. No database, no YouTube, no network beyond 127.0.0.1.
 */
const YT = `UC${'m'.repeat(22)}`;                   // the streamer's channel
const VIEWER = `UC${'v'.repeat(22)}`;
const LINE = `LCC.${'Ab1_'.repeat(30)}`;            // YouTube's message ids are long
const PROFILE = { id: 7, enabled: true };
const CHANNELS = [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }, { platform: 'youtube', platform_user_id: YT, login: 'maplehollow' }];

function setup({ live = true, note = '', send = { ok: true }, act = { status: 'ok', detail: 'done' } } = {}) {
    const did = [];
    const youtube = {
        status: (pid) => ({ channels: [{ channelId: YT, live }], quota: { used: 1240, limit: 10_000, mine: { used: 0, limit: 1000, note }, pid } }),
        deleteMessage: async (pid, ev) => { did.push(['delete', pid, ev.channelId, ev.metadata.messageId]); return act; },
        moderate: async (pid, ev, o) => { did.push(['moderate', pid, ev.user.id, o.seconds]); return act; },
    };
    const store = { listChannels: async () => CHANNELS, getTwitchGrant: async () => null };
    const sendChat = async (m) => { did.push(['say', m.platform, m.channelId, m.text, m.typed]); return send; };
    return { did, youtube, store, sendChat, tools: createLiveTools({ store, youtube, sendChat }) };
}
const refused = (code, re) => (e) => e instanceof ToolError && e.code === code && re.test(e.message);

test('a line to YouTube goes out as the channel, in the streamer\'s own words, with YouTube\'s own length', async () => {
    const s = setup();
    assert.deepEqual(await s.tools.linked(PROFILE), { twitch: true, kick: false, youtube: true });
    await s.tools.say(PROFILE, { platform: 'youtube', text: ' hello there ' });
    assert.deepEqual(s.did, [['say', 'youtube', YT, 'hello there', true]]);
    await assert.rejects(s.tools.say(PROFILE, { platform: 'youtube', text: 'x'.repeat(201) }), refused('too_long', /A YouTube chat message is at most 200 characters/));
    await assert.rejects(setup({ send: { ok: false, notLive: true, error: 'not live on YouTube (…)' } }).tools.say(PROFILE, { platform: 'youtube', text: 'hi' }), refused('not_live', /You are not live on YouTube/));
    await assert.rejects(setup({ send: { ok: false, error: 'Today\'s YouTube allowance is used up.' } }).tools.say(PROFILE, { platform: 'youtube', text: 'hi' }), refused('send_failed', /allowance is used up/));
});

test('without YouTube on this server it is no choice, and its lines cannot be acted on', async () => {
    const s = setup();
    const tools = createLiveTools({ store: s.store, sendChat: s.sendChat });
    assert.equal((await tools.linked(PROFILE)).youtube, false);
    assert.equal(await tools.youtubeUse(PROFILE), null);
    await assert.rejects(tools.say(PROFILE, { platform: 'youtube', text: 'hi' }), refused('bad_platform', /Choose Twitch or Kick/));
    await assert.rejects(tools.moderate(PROFILE, { platform: 'youtube', action: 'ban', userId: VIEWER }), refused('bad_platform', /Choose/));
    assert.deepEqual(s.did, []);
});

test('delete, time out and ban reach the message and the person; never the streamer; a refusal is a sentence', async () => {
    const s = setup();
    await s.tools.moderate(PROFILE, { platform: 'youtube', action: 'delete', messageId: LINE });
    await s.tools.moderate(PROFILE, { platform: 'youtube', action: 'timeout', userId: VIEWER });
    await s.tools.moderate(PROFILE, { platform: 'youtube', action: 'ban', userId: VIEWER });
    assert.deepEqual(s.did, [['delete', 7, YT, LINE], ['moderate', 7, VIEWER, 600], ['moderate', 7, VIEWER, null]]);
    await assert.rejects(s.tools.moderate(PROFILE, { platform: 'youtube', action: 'ban', userId: YT }), refused('self', /your own account/));
    await assert.rejects(s.tools.moderate(PROFILE, { platform: 'youtube', action: 'ban', userId: '12345' }), refused('no_user', /no user/));
    await assert.rejects(s.tools.moderate(PROFILE, { platform: 'youtube', action: 'delete', messageId: 'a b' }), refused('no_message', /no message/));
    const paused = setup({ act: { status: 'skipped', detail: 'paused: over 85% of today\'s YouTube allowance is used (a ban costs 200 units)' } });
    await assert.rejects(paused.tools.moderate(PROFILE, { platform: 'youtube', action: 'ban', userId: VIEWER }), refused('youtube_refused', /^Paused: over 85% .*\)\.$/));
    await assert.rejects(setup({ act: { status: 'skipped', detail: 'not live on YouTube' } }).tools.moderate(PROFILE, { platform: 'youtube', action: 'delete', messageId: LINE }), refused('youtube_refused', /YouTube has a chat only while you stream/));
});

test('the page gets what the guard says about the channel\'s share, and nothing while there is nothing to say', async () => {
    assert.deepEqual(await setup().tools.youtubeUse(PROFILE), { live: true, note: '' });
    assert.deepEqual(await setup({ live: false, note: 'Your share is used up.' }).tools.youtubeUse(PROFILE), { live: false, note: 'Your share is used up.' });
    assert.equal(QUOTA_COST['liveChatMessages.delete'], QUOTA_COST['liveChatMessages.insert'], 'the note says a deleted message costs the same as a line');
});

test('what the streamer types on YouTube is answered like a line typed there; what the bot sends is not', async () => {
    const noted = [];
    const svc = createYouTubeService({ store: { prefix: 'x_' }, ingest: { noteSent: (...a) => noted.push(a) }, auth: { token: async () => ({ ok: true, accessToken: 'a' }), tokenFor: async () => ({ accessToken: 'a' }) },
        api: { sendMessage: async () => ({}) }, quota: { allow: () => ({ ok: true }), level: () => 'normal' } });
    svc._channels.set(`7:${YT}`, { profileId: 7, channelId: YT, live: true, chatId: 'c1' });
    await svc.sendChat({ profileId: 7, channelId: YT, text: '!so wren', typed: true });
    assert.deepEqual(noted, []);
    await svc.sendChat({ profileId: 7, channelId: YT, text: 'Drink some water' });
    assert.deepEqual(noted, [['youtube', YT, 'Drink some water']]);
});

const chat = (id, platform, user, message, messageId) => ({ id, type: 'chat', platform, user, message, occurredAt: '2026-12-01T20:00:00Z', metadata: { messageId } });
const USE = { live: true, note: '' };
const live = (routes = {}) => openPage({
    view: 'studio-web-live', locals: { panel: null, page: {} }, scripts: ['studio-web/live.js'],
    routes: {
        'GET /stream/bot/api/session': { ok: true, live: true, streamStart: '2026-12-01T18:00:00Z', counts: { followers: 2 }, tips: [{ currency: 'USD', total: 28 }, { currency: 'EUR', total: 20.5 }], top: {} },
        'GET /stream/bot/api/events?limit=120': { ok: true, events: [] }, 'GET /stream/bot/api/overlays': { ok: true, overlays: [] },
        'GET /stream/bot/api/events?type=chat': { ok: true, events: [chat(3, 'youtube', { id: YT, name: 'Maple', roles: ['broadcaster'] }, 'Welcome in', 'own'), chat(2, 'youtube', { id: VIEWER, name: 'Fern', roles: [] }, 'hello', LINE)] },
        'GET /stream/bot/api/chat/panel': { ok: true, platforms: ['twitch', 'youtube'], youtubeUse: USE, mod: { connected: false }, reconnect: 'Reconnect Twitch to allow moderation' },
        ...routes,
    },
});

test('the page: every currency of the tips, and one alone as before', async () => {
    const page = await live();
    assert.equal(page.text('[data-kpi="tips"]'), '28 USD + 20.5 EUR');
    assert.equal(page.$('[data-kpi="tips"]').classList.contains('is-long'), true);
    const one = await live({ 'GET /stream/bot/api/session': { ok: true, counts: {}, tips: [{ currency: 'USD', total: 28 }], top: {} } });
    assert.deepEqual([one.text('[data-kpi="tips"]'), one.$('[data-kpi="tips"]').classList.contains('is-long')], ['28 USD', false]);
    const none = await live({ 'GET /stream/bot/api/session': { ok: true, counts: {}, tips: [], top: {} } });
    assert.equal(none.text('[data-kpi="tips"]'), '0');
});

test('the page: YouTube is a choice, and the number stands there once more than half of the share is used', async () => {
    let used = 500;
    const page = await live({
        'GET /stream/bot/api/chat/panel': () => ({ ok: true, platforms: ['twitch', 'youtube'], youtubeUse: { ...USE, note: used > 500 ? `You have used ${used} of the 1,000 units.` : '' }, mod: { connected: false } }),
        'POST /stream/bot/api/chat/say': () => { used += 20; return { ok: true, sent: true, platform: 'youtube' }; },
    });
    const sel = page.$('#swl-say-platform');
    assert.deepEqual([page.$$('#swl-say-platform option').map((o) => o.textContent), page.$('#swl-say-note').hidden], [['Twitch', 'YouTube'], true]);
    await page.change(sel, 'youtube');
    assert.equal(page.$('#swl-say-note').hidden, true, 'no number yet');
    assert.equal(page.$('#swl-say-text').maxLength, 200);
    page.$('#swl-say-text').value = 'hello YouTube';
    await page.submit(page.$('#swl-say'));
    assert.deepEqual(page.fetched.filter((f) => f.method === 'POST').map((f) => f.body), [{ platform: 'youtube', text: 'hello YouTube' }]);
    assert.deepEqual([page.$('#swl-say-note').hidden, page.text('#swl-say-note')], [false, 'You have used 520 of the 1,000 units.'], 'the count is read again');
    await page.change(sel, 'twitch');
    assert.deepEqual([page.$('#swl-say-note').hidden, page.$('#swl-say-text').maxLength], [true, 500]);
});

test('the page: a refusal stands under the chat, and not being live is said', async () => {
    const says = 'Your share of today\'s YouTube allowance is used up. It starts again at midnight Pacific time.';
    const page = await live({
        'GET /stream/bot/api/chat/panel': { ok: true, platforms: ['twitch', 'youtube'], youtubeUse: { live: false, note: says }, mod: { connected: false } },
        'POST /stream/bot/api/chat/say': { status: 409, ok: false, error: 'send_failed', message: says },
    });
    await page.change(page.$('#swl-say-platform'), 'youtube');
    assert.equal(page.text('#swl-say-note'), `You are not live on YouTube, and it has a chat only while you stream. ${says}`);
    page.$('#swl-say-text').value = 'hello';
    await page.submit(page.$('#swl-say'));
    assert.equal(page.text('#swl-chat-status'), says);
    assert.equal(page.$('#swl-say-text').value, 'hello', 'the line is still there');
});

test('the page: a YouTube line has the three buttons, the streamer\'s own has none, and they send its ids', async () => {
    const page = await live({ 'POST /stream/bot/api/chat/moderate': { ok: true, done: true } });
    const lines = page.$$('.sw-chat-line');
    const of = (name) => lines.find((l) => l.textContent.includes(name));
    assert.deepEqual([...of('Fern').querySelectorAll('button')].map((b) => b.textContent), ['Delete', 'Time out', 'Ban']);
    assert.equal(of('Maple').querySelectorAll('button').length, 0);
    for (const b of [...of('Fern').querySelectorAll('button')]) await page.click(b);
    assert.deepEqual(page.fetched.filter((f) => f.method === 'POST').map((f) => f.body), [
        { platform: 'youtube', action: 'delete', messageId: LINE, userId: VIEWER, seconds: null }, { platform: 'youtube', action: 'timeout', messageId: LINE, userId: VIEWER, seconds: 600 }, { platform: 'youtube', action: 'ban', messageId: LINE, userId: VIEWER, seconds: null }]);
    assert.deepEqual(page.confirms, ['Ban Fern on YouTube?']);
});

test('the OBS chat dock: the same for a key that may chat, with ids that are not cut short', async () => {
    const s = setup();
    const key = newDockKey();
    const device = { id: 5, kind: 'dock', profileId: 7, capabilities: ['dock', DOCK_CHAT] };
    const store = { ...s.store, deviceByTokenHash: async () => device, getProfile: async () => ({ ...PROFILE, storeChat: true }), touchDevice: async () => {}, listEvents: async () => [chat(2, 'youtube', { id: VIEWER, name: 'Fern' }, 'hello', LINE)] };
    const eng = createViewEngine({ viewsDir: path.join(ROOT, 'dashboard/views'), publicDir: path.join(ROOT, 'dashboard/public'), cache: false });
    const app = express();
    app.engine('ejs', (f, o, cb) => { try { cb(null, eng.renderFile(f, o)); } catch (e) { cb(e); } });
    app.set('views', path.join(ROOT, 'dashboard/views')); app.set('view engine', 'ejs');
    app.use(createDockRouter({ getSb: async () => ({ store, youtube: { service: s.youtube }, io: { sendChat: s.sendChat } }) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const html = await (await fetch(`${base}/stream/bot/dock/chat?key=${key}`)).text();
        assert.ok(html.includes('<option value="youtube">YouTube</option>'));
        assert.equal(/YouTube: /.test(html), false, 'nothing to say yet');
        assert.ok(html.includes(`data-message-id="${LINE}"`) && html.includes(`data-user-id="${VIEWER}"`), 'the whole ids');
        const r = await fetch(`${base}/stream/bot/dock/api/moderate`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Dock-Key': key }, body: JSON.stringify({ platform: 'youtube', action: 'delete', messageId: LINE }) });
        assert.equal(r.status, 200);
        assert.deepEqual(s.did, [['delete', 7, YT, LINE]]);
    } finally { server.closeAllConnections?.(); server.close(); }
    const off = await renderPage('stream-bot/dock', { theme: 'dark', page: 'chat', title: 'Chat', data: { events: [], storeChat: true, youtube: false, chat: { enabled: true, platforms: ['twitch', 'kick'], youtubeUse: null, mod: { delete: true, ban: true } } } });
    assert.equal(/YouTube: /.test(off), false);
    const half = await renderPage('stream-bot/dock', { theme: 'dark', page: 'chat', title: 'Chat', data: { events: [], storeChat: true, youtube: true, chat: { enabled: true, platforms: ['youtube'], youtubeUse: { live: true, note: 'You have used 520 of the 1,000 units.' }, mod: { delete: true, ban: true } } } });
    assert.match(half, /YouTube: You have used 520 of the 1,000 units\./);
});
