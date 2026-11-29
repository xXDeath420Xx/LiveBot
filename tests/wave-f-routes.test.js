import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createTtsRouter } from '../dashboard/routes/studio-web-tts.js';
import { attachTts } from '../core/stream-bot/tts/index.js';
import { createExtVerifier, extOrigin } from '../core/stream-bot/tts/ext.js';
import { createFeed } from '../core/stream-bot/feed.js';
import jwt from 'jsonwebtoken';

/*
 * Studio Web Wave F routes (dashboard/routes/studio-web-tts.js) against a fake stream bot with the real tts module attached: no
 * database, no chat, no speaker, no Twitch. The extension routes use a real HS256 token signed with a test secret.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000999';
const KEY = 'abcdefghijklmnop';
const SECRET = Buffer.from('test-extension-secret-0123456789');
const CATALOG = [
    { id: 'joe', label: 'Joe', engine: 'piper', licence: { kind: 'open', text: 'CC0' }, licenceLabel: 'Free to use', defaultTag: 'joe', defaultOn: true, defaultPremium: false },
    { id: 'ryan', label: 'Ryan', engine: 'piper', licence: { kind: 'noncommercial', text: 'CC BY-NC-SA 4.0' }, licenceLabel: 'Non-commercial only', defaultTag: 'ryan', defaultOn: false, defaultPremium: false },
];

async function fakeSb({ ttsPlus = {}, scopes = ['channel:manage:redemptions', 'bits:read', 'channel:read:subscriptions'] } = {}) {
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, displayName: 'Maple Hollow', settings: { ttsPlus, publicPage: { public: true, key: KEY }, mediashare: { overlay: { keyEnc: '{}' } } } };
    const chans = [{ platform: 'twitch', platform_user_id: '900000001', login: 'maplehollow_tv' }];
    const points = new Map([['900000002', 500]]);
    const calls = [];
    const box = {
        store: {
            prefix: 'stream_bot_', ensureProfile: async () => profile, getProfile: async () => profile, listChannels: async () => chans,
            getTwitchGrant: async () => ({ status: 'active', scopes }), listAutomations: async () => [],
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = JSON.parse(JSON.stringify(v)); },
            profilesForChannel: async (p, id) => (p === 'twitch' && id === '900000001' ? [{ profileId: 7 }] : []),
        },
        feed: createFeed(), logger: null, pool: null,
        hub: { use: () => {}, handler: () => null },
        io: { channelsFor: async () => chans, sendChat: async (m) => { calls.push(['chat', m.text]); return { ok: true }; } },
        ingest: { internal: () => 1, allowInternal: () => {} },
        viewers: {
            service: {
                settingsFor: async () => ({ currency: 'acorns' }),
                ensureViewer: async (pid, ev) => ({ id: Number(ev.user.id) }),
                changePoints: async (pid, vid, amount, o) => {
                    const b = points.get(String(vid)) ?? 0;
                    if (o.strict && b + amount < 0) return { ok: false, error: 'not_enough', balance: b };
                    points.set(String(vid), b + amount); calls.push(['points', vid, amount]); return { ok: true, balance: b + amount };
                },
            },
            vstore: { byAccount: async (pid, p, id) => (points.has(String(id)) ? { id: Number(id), login: 'fan', name: 'Fan', roles: [], points: points.get(String(id)) } : null) },
        },
        community: { media: {
            say: async () => ({ ok: true }), speakParts: async (p, parts) => { calls.push(['speak', parts.map((x) => x.text || x.id).join('|')]); return { ok: true }; },
            broadcast: () => 1, onAttach: () => {}, pageCount: () => 1, dropPending: () => {},
            ttsSettingsOf: async () => ({ mask: true, words: [], volume: 70 }), saveTtsSettings: async () => {},
            profileForKey: async (k) => (k === `sbs_${'a'.repeat(32)}` ? 7 : null), pageKey: async () => `sbs_${'a'.repeat(32)}`, pageUrl: (k) => `https://x/stream/bot/overlay/mediashare/${k}`,
        } },
        sounds: { list: async () => [], get: async () => null, filePath: () => '/nonexistent' },
        overlays: { service: { use: (p) => p.bind({ entry: () => null, sendAll: () => 0 }), status: () => ({ 12: { online: 1, previews: 0 } }) },
            ostore: { list: async () => [{ id: 12, name: 'Alerts', type: 'alerts' }], get: async (pid, id) => (id === 12 ? { id: 12, profileId: 7, name: 'Alerts' } : null) } },
    };
    box.tts = await attachTts(box, { catalog: async () => CATALOG, timers: false, tstore: { available: async () => false } });
    const db = { query: async (sql, params) => [params?.[0] === KEY ? [{ id: 7, display_name: 'Maple Hollow', settings: JSON.stringify(profile.settings) }] : []] };
    return { sb: box, profile, calls, db, points };
}
async function app({ user = { id: OWNER, username: 'juniper' }, theme = 'dark', ...o } = {}) {
    const f = await fakeSb(o);
    const a = express();
    a.use(express.json());
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme; next(); });
    a.use('/', createTtsRouter({ getSb: async () => f.sb, db: f.db, verifyExt: createExtVerifier({ secret: SECRET }) }));
    return { a, f };
}
function req(a, method, url, body, headers = {}) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            const data = body === undefined ? null : JSON.stringify(body);
            const r = http.request({ host: '127.0.0.1', port: srv.address().port, method, path: url, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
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
const PAGES = { tts: 'studio-web-tts', 'overlay-remote': 'studio-web-overlay-remote' };
const ON = { enabled: true, readNames: false, sources: { chat: { on: true, cost: 100, cooldownSec: 0 }, extension: { on: true, cost: 40, premiumCost: 90 } }, library: { voices: {}, sounds: {}, defaultVoice: 'joe' } };
const token = (claims) => `Bearer ${jwt.sign({ exp: Math.floor(Date.now() / 1000) + 60, opaque_user_id: 'U123', channel_id: '900000001', role: 'viewer', ...claims }, SECRET, { algorithm: 'HS256' })}`;
const ORIGIN = 'https://7k7fn5nym3jx13sdl4d56yxlu0cytp.ext-twitch.tv';

test('every API route needs a session; the pages send a signed-out visitor to sign in', async () => {
    const { a } = await app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/tts'], ['PUT', '/stream/bot/api/tts'], ['POST', '/stream/bot/api/tts/control'], ['POST', '/stream/bot/api/tts/try'],
        ['GET', '/stream/bot/api/tts/viewers'], ['DELETE', '/stream/bot/api/tts/viewers/1'], ['GET', '/stream/bot/api/overlay-remote'], ['POST', '/stream/bot/api/overlay-remote']]) {
        assert.equal((await req(a, m, u, m === 'GET' || m === 'DELETE' ? undefined : {})).status, 401, `${m} ${u}`);
    }
    for (const p of Object.keys(PAGES)) {
        const r = await req(a, 'GET', `/studio/web/${p}`);
        assert.equal(r.status, 302);
        assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent(`/studio/web/${p}`)}`);
    }
});

test('the pages render in Dark, Light and Sand with no inline script or style; menu links; scripts write text only; tokens-only CSS', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = await app({ theme });
        for (const [p, view] of Object.entries(PAGES)) {
            const r = await req(a, 'GET', `/studio/web/${p}`);
            assert.equal(r.status, 200, `${p} ${theme}: ${r.text.slice(0, 300)}`);
            assert.ok(r.text.includes(`data-theme="${theme}"`));
            assert.ok(r.text.includes(`src="/js/studio-web/${p === 'tts' ? 'tts' : 'overlay-remote'}.js"`));
            assert.ok(r.text.includes('aria-current="page"'), `${p}: the menu marks it`);
            assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read(`dashboard/views/${view}.ejs`)), `${p}: no inline script`);
            assert.ok(!/\sstyle="/.test(read(`dashboard/views/${view}.ejs`)), `${p}: no inline styles`);
        }
    }
    const nav = read('dashboard/views/partials/studio-web-shell-open.ejs');
    for (const p of Object.keys(PAGES)) assert.ok(nav.includes(`'/studio/web/${p}'`), p);
    for (const f of ['dashboard/public/js/studio-web/tts.js', 'dashboard/public/js/studio-web/overlay-remote.js', 'dashboard/public/js/stream-bot-tts-status.js', 'dashboard/public/js/stream-bot-mediashare.js']) {
        assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(read(f)), f);
    }
    const css = read('dashboard/public/css/studio-web-tts.css').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/#[0-9a-f]{3,6}\b|rgba?\(/i.test(css), 'theme tokens only');
    const all = [...Object.values(PAGES), 'stream-bot-public-tts'].map((v) => read(`dashboard/views/${v}.ejs`).replace(/<%[\s\S]*?%>/g, ' ').replace(/\sdata-[a-z]+="[^"]*"/g, ' ')).join('\n');
    assert.doesNotMatch(all, /\b(buy|purchase|premium|upgrade|subscribe to unlock)\b/i, 'nothing is sold');
    assert.doesNotMatch(read('frontend/greenhouse/src/tts-panel.js').replace(/^\/\/.*$/gm, ''), /\bbits\b|useBits|getProducts|onTransactionComplete/i, 'the panel never uses Bits');
});

test('settings start off; a save is checked and stored; missing scopes say "Reconnect Twitch to enable …"', async () => {
    const { a, f } = await app({ scopes: ['channel:manage:broadcast'] });
    const r = await req(a, 'GET', '/stream/bot/api/tts');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.settings.enabled, false);
    assert.equal(r.body.voices.find((v) => v.id === 'ryan').on, false, 'non-commercial voice off by default');
    assert.equal(r.body.defaultVoice, 'joe');
    assert.deepEqual(r.body.permissions.points, { ok: false, message: 'Reconnect Twitch to enable channel point text to speech.', reconnectHref: '/stream/bot/connections' });
    assert.equal(r.body.permissions.bits.ok, false);
    assert.equal(r.body.guideUrl, null, 'no guide while TTS is off');
    const bad = await req(a, 'PUT', '/stream/bot/api/tts', { sources: { chat: { command: 'voice' } }, viewerVoice: { command: 'voice' } });
    assert.equal(bad.status, 400);
    const ok = await req(a, 'PUT', '/stream/bot/api/tts', { enabled: true, sources: { chat: { on: true, cost: 25 } } });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(f.profile.settings.ttsPlus.sources.chat.cost, 25);
    const r2 = await req(a, 'GET', '/stream/bot/api/tts');
    assert.match(r2.body.guideUrl, /\/stream\/bot\/page\/abcdefghijklmnop\/tts$/);
    assert.match(r2.body.statusUrl || '', /mediashare\/sbs_a+\/status$/);
});

test('controls, try and the overlay remote', async () => {
    const { a, f } = await app({ ttsPlus: ON });
    const p = await req(a, 'POST', '/stream/bot/api/tts/control', { action: 'pause' });
    assert.equal(p.status, 200, p.text);
    assert.equal(p.body.queue.paused, true);
    assert.equal((await req(a, 'POST', '/stream/bot/api/tts/control', { action: 'explode' })).status, 400);
    assert.equal((await req(a, 'POST', '/stream/bot/api/tts/control', { action: 'approve' })).status, 409, 'nothing to approve');
    const t = await req(a, 'POST', '/stream/bot/api/tts/try', { text: 'hello joe: again ryan: not on' });
    assert.equal(t.status, 200, t.text);
    assert.deepEqual(t.body.parts, [{ kind: 'speech', voice: 'joe', text: 'hello again ryan: not on' }], 'a voice that is off is not a tag');
    assert.equal(t.body.read, null);
    assert.equal(f.calls.filter((c) => c[0] === 'speak').length, 0, 'Check never reads anything');
    const list = await req(a, 'GET', '/stream/bot/api/overlay-remote');
    assert.deepEqual(list.body.overlays, [{ id: 12, name: 'Alerts', type: 'alerts', online: 1, hidden: false }]);
    const hide = await req(a, 'POST', '/stream/bot/api/overlay-remote', { overlay: 12, action: 'hide' });
    assert.equal(hide.body.hidden, true);
    assert.equal((await req(a, 'POST', '/stream/bot/api/overlay-remote', { overlay: 13, action: 'hide' })).status, 404, 'not one of theirs');
    assert.equal((await req(a, 'POST', '/stream/bot/api/overlay-remote', { overlay: 12, action: 'delete' })).status, 400);
});

test('the public guide shows only while TTS is on, lists enabled voices only, and serves previews only for them', async () => {
    const off = await app();
    assert.equal((await req(off.a, 'GET', `/stream/bot/page/${KEY}/tts`)).status, 404);
    const { a } = await app({ user: null, ttsPlus: ON });
    const r = await req(a, 'GET', `/stream/bot/page/${KEY}/tts`);
    assert.equal(r.status, 200, r.text.slice(0, 400));
    assert.match(r.text, /Maple Hollow: text to speech/);
    assert.match(r.text, /<code>joe<\/code>/);
    assert.doesNotMatch(r.text, /<code>ryan<\/code>/, 'a voice that is off is not listed');
    assert.match(r.text, /costs 100 acorns/);
    assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow');
    assert.equal((await req(a, 'GET', `/stream/bot/page/${KEY}/tts/voice/ryan`)).status, 404);
    assert.equal((await req(a, 'GET', `/stream/bot/page/${KEY}/tts/sound/0123456789abcdef`)).status, 404);
    assert.equal((await req(a, 'GET', '/stream/bot/page/nopenopenopenope/tts')).status, 404);
    assert.equal((await req(a, 'GET', `/stream/bot/overlay/mediashare/sbs_${'b'.repeat(32)}/status`)).status, 404);
    assert.equal((await req(a, 'GET', `/stream/bot/overlay/mediashare/sbs_${'a'.repeat(32)}/status`)).status, 200);
});

test('extension panel: CORS only for the extension origin; a signed token is required; identity and a known viewer are needed; loyalty points only', async () => {
    assert.equal(extOrigin(ORIGIN), true);
    assert.equal(extOrigin('https://evil.example'), false);
    const { a, f } = await app({ user: null, ttsPlus: ON });
    const pre = await req(a, 'OPTIONS', '/stream/bot/api/ext/tts/config', undefined, { Origin: ORIGIN });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], ORIGIN);
    assert.equal((await req(a, 'OPTIONS', '/stream/bot/api/ext/tts/config', undefined, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await req(a, 'GET', '/stream/bot/api/ext/tts/config')).status, 401);
    const forged = `Bearer ${jwt.sign({ exp: Math.floor(Date.now() / 1000) + 60, opaque_user_id: 'U1', channel_id: '900000001', role: 'viewer' }, 'wrong-secret-wrong-secret-123456', { algorithm: 'HS256' })}`;
    assert.equal((await req(a, 'GET', '/stream/bot/api/ext/tts/config', undefined, { Authorization: forged })).status, 401);
    const anon = await req(a, 'GET', '/stream/bot/api/ext/tts/config', undefined, { Authorization: token({}), Origin: ORIGIN });
    assert.equal(anon.status, 200, anon.text);
    assert.equal(anon.body.enabled, true);
    assert.equal(anon.body.needsIdentity, true);
    assert.deepEqual(anon.body.voices.map((v) => v.tag), ['joe']);
    assert.equal(anon.headers['access-control-allow-origin'], ORIGIN);
    assert.equal((await req(a, 'POST', '/stream/bot/api/ext/tts/send', { text: 'hi' }, { Authorization: token({}) })).body.error, 'needs_identity');
    const unknown = await req(a, 'POST', '/stream/bot/api/ext/tts/send', { text: 'hi' }, { Authorization: token({ user_id: '900000099' }) });
    assert.equal(unknown.body.error, 'unknown_viewer');
    const known = await req(a, 'GET', '/stream/bot/api/ext/tts/config', undefined, { Authorization: token({ user_id: '900000002' }) });
    assert.equal(known.body.balance, 500);
    assert.equal(known.body.currency, 'acorns');
    const sent = await req(a, 'POST', '/stream/bot/api/ext/tts/send', { text: 'hello from the panel', voice: 'joe' }, { Authorization: token({ user_id: '900000002' }) });
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.body.cost, 40);
    assert.equal(sent.body.balance, 460);
    assert.deepEqual(f.calls.find((c) => c[0] === 'points'), ['points', 900000002, -40]);
    assert.deepEqual(f.calls.find((c) => c[0] === 'speak'), ['speak', 'hello from the panel']);
    assert.equal((await req(a, 'POST', '/stream/bot/api/ext/tts/send', { text: 'x', voice: 'ryan' }, { Authorization: token({ user_id: '900000002' }) })).status, 400, 'only enabled voices');
    const otherChannel = await req(a, 'GET', '/stream/bot/api/ext/tts/config', undefined, { Authorization: token({ channel_id: '123' }) });
    assert.equal(otherChannel.status, 404);
    const offApp = await app({ user: null, ttsPlus: { ...ON, sources: { ...ON.sources, extension: { on: false } } } });
    assert.deepEqual((await req(offApp.a, 'GET', '/stream/bot/api/ext/tts/config', undefined, { Authorization: token({}) })).body, { ok: true, enabled: false });
});

test('the TTS extension panel is built only with --with-tts: the default panel build does not include it', () => {
    const b = read('frontend/greenhouse/build.mjs');
    assert.match(b, /withTts \? 'panel-tts-entry\.js' : null/);
    assert.match(b, /withTts: args\.has\('--with-tts'\)/);
    assert.match(read('frontend/greenhouse/src/panel-tts-entry.js'), /import '\.\/tts-panel\.js';\s*import '\.\/main\.js';/);
    assert.doesNotMatch(read('frontend/greenhouse/src/main.js'), /tts-panel/, 'main.js (the reviewed panel) does not import it');
});
