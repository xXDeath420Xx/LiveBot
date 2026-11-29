import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createAiRouter as createAiRoutes } from '../dashboard/routes/studio-web-ai.js';
import { attachAiChat } from '../core/stream-bot/ai-chat/index.js';
import { createAiRouter } from '../core/stream-bot/ai-chat/router.js';
import { createFeed } from '../core/stream-bot/feed.js';

/*
 * Studio Web Wave E routes (dashboard/routes/studio-web-ai.js) against a fake stream bot with the real ai-chat module attached and a
 * mocked model: no database, no chat, no model. The tries never post or remove anything.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000999';
const OWN = '900000001';

async function fakeSb({ scopes = ['moderator:manage:chat_messages', 'moderator:manage:banned_users'], twitch = true } = {}) {
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, settings: {} };
    const chans = twitch ? [{ platform: 'twitch', platform_user_id: OWN, login: 'maplehollow_tv' }] : [];
    const sent = [];
    const box = {
        store: {
            prefix: 'stream_bot_', ensureProfile: async () => profile, getProfile: async () => profile, listChannels: async () => chans,
            getTwitchGrant: async () => (twitch ? { twitch_user_id: OWN, status: 'active', scopes } : null),
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = JSON.parse(JSON.stringify(v)); },
        },
        feed: createFeed(), logger: null, pool: null,
        io: { channelsFor: async () => chans, sendChat: async (m) => { sent.push(m); return { ok: true }; }, streamInfo: async () => ({ live: true, category: 'Hades' }) },
        ingest: { internal: () => 1, allowInternal: () => {} },
    };
    const router = createAiRouter({ endpoints: [{ url: 'http://127.0.0.1:11434', model: 'qwen3.6:35b-a3b' }],
        ollama: async (ep, p) => (p.json ? '{"spoiler":0,"backseat":0.9,"reason":"directions"}' : 'Hades runs on Fridays.'), gemini: async () => 'x', geminiReady: async () => false });
    box.ai = await attachAiChat(box, { router, screen: async () => ({ action: 'none' }), filtersFor: async () => [], schedule: async () => [], commands: async () => [] });
    return { sb: box, profile, sent };
}
async function app({ user = { id: OWNER, username: 'juniper' }, theme = 'dark', ...o } = {}) {
    const f = await fakeSb(o);
    const a = express();
    a.use(express.json());
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createAiRoutes({ getSb: async () => f.sb }));
    return { a, f };
}
function req(a, method, url, body) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
                let s = '';
                res.on('data', (c) => { s += c; });
                res.on('end', () => { srv.close(); let j = null; try { j = JSON.parse(s); } catch { /* HTML */ } resolve({ status: res.statusCode, body: j, text: s, headers: res.headers }); });
            });
            r.on('error', (e) => { srv.close(); reject(e); });
            if (data) r.write(data);
            r.end();
        });
    });
}
const PAGES = { 'ai-chat': 'studio-web-ai-chat', 'chat-guard': 'studio-web-chat-guard' };

test('every API route needs a session; the pages send a signed-out visitor to sign in', async () => {
    const { a } = await app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/ai-chat'], ['PUT', '/stream/bot/api/ai-chat'], ['POST', '/stream/bot/api/ai-chat/state'], ['POST', '/stream/bot/api/ai-chat/try'], ['POST', '/stream/bot/api/ai-chat/guard/try']]) {
        assert.equal((await req(a, m, u, m === 'GET' ? undefined : {})).status, 401, `${m} ${u}`);
    }
    for (const p of Object.keys(PAGES)) {
        const r = await req(a, 'GET', `/studio/web/${p}`);
        assert.equal(r.status, 302);
        assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent(`/studio/web/${p}`)}`);
    }
});

test('the pages render in Dark, Light and Sand with no inline script or style, the menu links them, the script writes text only', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = await app({ theme });
        for (const [p, view] of Object.entries(PAGES)) {
            const r = await req(a, 'GET', `/studio/web/${p}`);
            assert.equal(r.status, 200, `${p} ${theme}: ${r.text.slice(0, 300)}`);
            assert.ok(r.text.includes(`data-theme="${theme}"`));
            assert.ok(r.text.includes('src="/js/studio-web/ai-chat.js"'));
            assert.ok(r.text.includes('aria-current="page"'), `${p}: the menu marks it`);
            assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read(`dashboard/views/${view}.ejs`)), `${p}: no inline script`);
            assert.ok(!/\sstyle="/.test(read(`dashboard/views/${view}.ejs`)), `${p}: no inline styles`);
        }
    }
    const nav = read('dashboard/views/partials/studio-web-shell-open.ejs');
    for (const p of Object.keys(PAGES)) assert.ok(nav.includes(`'/studio/web/${p}'`), p);
    assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(read('dashboard/public/js/studio-web/ai-chat.js')));
    const css = read('dashboard/public/css/studio-web-ai.css').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/#[0-9a-f]{3,6}\b|rgba?\(/i.test(css), 'theme tokens only');
    const all = Object.values(PAGES).map((v) => read(`dashboard/views/${v}.ejs`)).join('\n');
    assert.doesNotMatch(all, /\b(buy|purchase|premium|upgrade|subscribe to unlock)\b/i, 'nothing is sold');
});

test('settings: everything starts off; saves are checked; YouTube is reported unavailable on this server', async () => {
    const { a, f } = await app();
    const r = await req(a, 'GET', '/stream/bot/api/ai-chat');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.settings.reply.enabled, false);
    assert.equal(r.body.settings.reply.cloud, false);
    assert.equal(r.body.settings.guard.enabled, false);
    assert.equal(r.body.status.youtube, false);
    assert.equal(r.body.status.gemini, false);
    assert.deepEqual(r.body.permissions.guardDelete, { ok: true });
    assert.deepEqual(r.body.state, { off: false, paused: false, until: null, by: null });
    const bad = await req(a, 'PUT', '/stream/bot/api/ai-chat', { reply: { enabled: true, command: 'ai' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /different names/);
    const ok = await req(a, 'PUT', '/stream/bot/api/ai-chat', { reply: { enabled: true, name: 'Nova', faq: 'Q? A.' } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(f.profile.settings.aiChat.reply.name, 'Nova', 'stored in the profile settings');
});

test('missing moderation scopes say "Reconnect Twitch to enable …"', async () => {
    const { a } = await app({ scopes: ['channel:manage:broadcast'] });
    const r = await req(a, 'GET', '/stream/bot/api/ai-chat');
    assert.deepEqual(r.body.permissions.guardDelete, { ok: false, message: 'Reconnect Twitch to enable removals by the AI chat guard.', reconnectHref: '/stream/bot/connections' });
    assert.equal(r.body.permissions.guardTimeout.ok, false);
});

test('the switch, "Try a question" and "Try a message": nothing is posted or removed', async () => {
    const { a, f } = await app();
    const p = await req(a, 'POST', '/stream/bot/api/ai-chat/state', { what: 'pause', minutes: 10 });
    assert.equal(p.status, 200);
    assert.equal(p.body.state.paused, true);
    assert.equal((await req(a, 'POST', '/stream/bot/api/ai-chat/state', { what: 'explode' })).status, 400);
    const t = await req(a, 'POST', '/stream/bot/api/ai-chat/try', { question: 'when do you stream?' });
    assert.equal(t.status, 200, t.text);
    assert.equal(t.body.said, 'Hades runs on Fridays.');
    assert.equal(t.body.model, 'qwen3.6:35b-a3b');
    assert.equal((await req(a, 'POST', '/stream/bot/api/ai-chat/try', { question: '' })).status, 400);
    const g = await req(a, 'POST', '/stream/bot/api/ai-chat/guard/try', { text: 'go left you missed the chest', game: 'Hades' });
    assert.equal(g.body.kind, 'backseat');
    assert.equal(g.body.action, 'warn');
    assert.equal(f.sent.length, 0, 'nothing reached chat');
});
