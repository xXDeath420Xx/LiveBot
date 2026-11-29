import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createMediaRouter } from '../dashboard/routes/studio-web-media.js';
import { attachMedia } from '../core/stream-bot/media/index.js';
import { createFeed } from '../core/stream-bot/feed.js';
import { defaultConfig } from '../core/stream-bot/overlays/config.js';

/*
 * Studio Web Wave D routes (dashboard/routes/studio-web-media.js) against a fake stream bot with the real media module attached: no
 * database, no chat, no Twitch, GIPHY or Open-Meteo. Nothing is clipped, posted or played anywhere real.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const OWNER = '100000000000000999';
const OWN = '900000001';

async function fakeSb({ scopes = ['clips:edit'], twitch = true } = {}) {
    const profile = { id: 7, enabled: true, ownerDiscordId: OWNER, settings: {} };
    const chans = twitch ? [{ platform: 'twitch', platform_user_id: OWN, login: 'maplehollow_tv' }] : [];
    const entries = [{ overlay: { id: 100, profileId: 7, type: 'clips', name: 'Clips', config: defaultConfig('clips') }, clients: new Set([{}]) }];
    const sent = [];
    const ovc = {
        use(p) { p.bind({ forProfile: () => entries, all: () => entries, sendAll: (e, n, d) => { sent.push(d); return 1; }, entry: (id) => entries.find((e) => e.overlay.id === Number(id)) || null }); },
        status: () => ({ 100: { online: 1 } }),
    };
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/helix/clips') {
            const ids = u.searchParams.getAll('id');
            if (ids.length) return { ok: true, status: 200, json: async () => ({ data: ids.filter((i) => i !== 'Missing999').map((id) => ({ id, broadcaster_id: id.startsWith('Own') ? OWN : '111', broadcaster_name: 'X', title: id, duration: 10, view_count: 1 })) }) };
            return { ok: true, status: 200, json: async () => ({ data: [{ id: 'OwnClipAAA', broadcaster_id: OWN, title: 'A', view_count: 5, duration: 10, created_at: '2026-11-01T00:00:00Z' }, { id: 'OwnClipBBB', broadcaster_id: OWN, title: 'B', view_count: 50, duration: 20, created_at: '2026-10-01T00:00:00Z' }], pagination: { cursor: 'next-page' } }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
    };
    const box = {
        store: {
            prefix: 'stream_bot_', ensureProfile: async () => profile, getProfile: async () => profile, listChannels: async () => chans,
            profilesForChannel: async () => [{ profileId: 7 }], getTwitchGrant: async () => (twitch ? { twitch_user_id: OWN, status: 'active', scopes } : null),
            setSettingsKey: async (pid, k, v) => { profile.settings[k] = JSON.parse(JSON.stringify(v)); }, getAutomation: async () => null,
        },
        feed: createFeed(), logger: null, pool: null,
        io: { channelsFor: async () => chans, sendChat: async () => ({ ok: true }), streamInfo: async () => ({ live: true }) },
        ingest: { internal: () => 1, allowInternal: () => {} }, engine: { runAutomation: async () => ({ status: 'ok', steps: [] }) }, helix: {},
        overlays: { service: ovc, emotes: null, ostore: { list: async () => entries.map((e) => e.overlay) } },
    };
    box.media = await attachMedia(box, { fetchImpl, appToken: async () => 't', lookupUser: async (l) => (l === 'bramblebyte' ? { id: '111', login: l, display_name: 'BrambleByte' } : null), catalog: null,
        gifs: { available: () => false, find: async () => ({ error: 'GIF search is not set up on this server.' }) }, steam: { available: () => true },
        weather: { geocode: async (q) => (q === 'Springfield' ? [{ name: 'Springfield', label: 'Springfield, Missouri, United States', lat: 37.2, lon: -93.3, timeZone: 'America/Chicago' }] : []) } });
    return { sb: box, profile, sent };
}
async function app({ user = { id: OWNER, username: 'juniper' }, theme = 'dark', ...o } = {}) {
    const f = await fakeSb(o);
    const a = express();
    a.use(express.json());
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; req.session = {}; res.locals.uiTheme = theme;
        res.setHeader('Content-Security-Policy', "default-src 'self'; frame-src https://www.youtube-nocookie.com"); next(); });
    a.use('/', createMediaRouter({ getSb: async () => f.sb }));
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
const PAGES = ['clips', 'media', 'widget-api'];
const SCRIPTS = { clips: 'clips.js', media: 'media.js', 'widget-api': 'widget-api.js' };

test('every API route needs a session; the pages send a signed-out visitor to sign in', async () => {
    const { a } = await app({ user: null });
    for (const [m, u] of [['GET', '/stream/bot/api/media'], ['PUT', '/stream/bot/api/media'], ['GET', '/stream/bot/api/media/clips'], ['POST', '/stream/bot/api/media/clips/play'],
        ['POST', '/stream/bot/api/media/clips/channel'], ['POST', '/stream/bot/api/media/words'], ['POST', '/stream/bot/api/media/gif'], ['GET', '/stream/bot/api/media/places?q=London']]) {
        assert.equal((await req(a, m, u, m === 'GET' ? undefined : {})).status, 401, `${m} ${u}`);
    }
    for (const p of PAGES) {
        const r = await req(a, 'GET', `/studio/web/${p}`);
        assert.equal(r.status, 302);
        assert.equal(r.headers.location, `/auth/discord?returnTo=${encodeURIComponent(`/studio/web/${p}`)}`);
    }
});

test('the pages render in Dark, Light and Sand with no inline script, the menu links them, scripts write text only, styles use theme tokens', async () => {
    for (const theme of ['dark', 'light', 'sand']) {
        const { a } = await app({ theme });
        for (const p of PAGES) {
            const r = await req(a, 'GET', `/studio/web/${p}`);
            assert.equal(r.status, 200, `${p} ${theme}: ${r.text.slice(0, 300)}`);
            assert.ok(r.text.includes(`data-theme="${theme}"`));
            assert.ok(r.text.includes(`src="/js/studio-web/${SCRIPTS[p]}"`));
            assert.ok(r.text.includes('aria-current="page"'), `${p}: the menu marks it`);
            assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(read(`dashboard/views/studio-web-${p}.ejs`)), `${p}: no inline script`);
            assert.ok(!/\sstyle="/.test(read(`dashboard/views/studio-web-${p}.ejs`)), `${p}: no inline styles`);
        }
        const clips = await req(a, 'GET', '/studio/web/clips');
        assert.match(clips.headers['content-security-policy'], /frame-src https:\/\/clips\.twitch\.tv /, 'the clip preview may frame Twitch\'s clip player');
        assert.doesNotMatch((await req(a, 'GET', '/studio/web/media')).headers['content-security-policy'], /clips\.twitch\.tv/, 'only that page');
    }
    const nav = read('dashboard/views/partials/studio-web-shell-open.ejs');
    for (const p of PAGES) assert.ok(nav.includes(`'/studio/web/${p}'`), p);
    for (const s of Object.values(SCRIPTS)) assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(read(`dashboard/public/js/studio-web/${s}`)), `${s} writes text only`);
    const css = read('dashboard/public/css/studio-web-media.css').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/#[0-9a-f]{3,6}\b|rgba?\(/i.test(css), 'theme tokens only, no fixed colours');
    const all = PAGES.map((p) => read(`dashboard/views/studio-web-${p}.ejs`)).join('\n');
    assert.doesNotMatch(all, /facebook|instagram|threads|whatsapp/i);
    assert.doesNotMatch(all, /\b(buy|purchase|premium|upgrade|subscribe to unlock)\b/i, 'nothing is sold');
});

test('settings: read with what is set up and the overlays you have; save checks each part', async () => {
    const { a, f } = await app();
    const r = await req(a, 'GET', '/stream/bot/api/media');
    assert.equal(r.status, 200);
    assert.equal(r.body.settings.gif.enabled, false, '!gif starts off');
    assert.equal(r.body.settings.autoClip.enabled, false, 'automatic clips start off');
    assert.deepEqual(r.body.overlays, [{ id: 100, type: 'clips', name: 'Clips', open: true }]);
    assert.deepEqual(r.body.available, { gifs: false, steam: true });
    assert.deepEqual(r.body.permissions.autoClip, { ok: true });
    const bad = await req(a, 'PUT', '/stream/bot/api/media', { autoClip: { enabled: true, emotes: '' } });
    assert.equal(bad.status, 400);
    assert.match(bad.body.message, /at least one emote/);
    const same = await req(a, 'PUT', '/stream/bot/api/media', { gif: { command: 'words' } });
    assert.match(same.body.message, /its own name/);
    const ok = await req(a, 'PUT', '/stream/bot/api/media', { autoClip: { enabled: true, emotes: 'PogChamp KEKW', cooldownMin: 1 }, pasted: 'everyone', gif: { enabled: true, command: '!GIF' } });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(ok.body.settings.autoClip.emotes, ['PogChamp', 'KEKW']);
    assert.equal(ok.body.settings.autoClip.cooldownMin, 3, 'never under three minutes');
    assert.equal(ok.body.settings.gif.command, 'gif');
    assert.equal(f.profile.settings.media.pasted, 'everyone', 'stored in the profile settings');
});

test('automatic clips without clips:edit say "Reconnect Twitch to enable automatic clips"; no Twitch link says to link it', async () => {
    const { a } = await app({ scopes: ['channel:manage:broadcast'] });
    const r = await req(a, 'GET', '/stream/bot/api/media');
    assert.deepEqual(r.body.permissions.autoClip, { ok: false, message: 'Reconnect Twitch to enable automatic clips.', reconnectHref: '/stream/bot/connections' });
    const none = await app({ twitch: false });
    const c = await req(none.a, 'GET', '/stream/bot/api/media/clips');
    assert.equal(c.status, 409);
    assert.match(c.body.message, /Link your Twitch channel/);
});

test('the clip browser lists your clips (dates, featured, newest), plays only your own clips, and a channel test plays its top clip', async () => {
    const { a, f } = await app();
    const r = await req(a, 'GET', '/stream/bot/api/media/clips?from=2026-10-01&to=2026-11-23&featured=1&sort=newest');
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.body.clips.map((c) => c.id), ['OwnClipAAA', 'OwnClipBBB'], 'newest first');
    assert.equal(r.body.cursor, 'next-page');
    assert.equal((await req(a, 'GET', '/stream/bot/api/media/clips?from=2026-11-10&to=2026-11-01')).status, 400);
    const play = await req(a, 'POST', '/stream/bot/api/media/clips/play', { id: 'OwnClipAAA' });
    assert.equal(play.body.sent, 1);
    assert.equal(f.sent.pop().play.id, 'OwnClipAAA');
    assert.equal((await req(a, 'POST', '/stream/bot/api/media/clips/play', { id: 'OtherClip1' })).status, 404, 'another channel\'s clip');
    assert.equal((await req(a, 'POST', '/stream/bot/api/media/clips/play', { id: '<x>' })).status, 400);
    const ch = await req(a, 'POST', '/stream/bot/api/media/clips/channel', { channel: '@BrambleByte' });
    assert.equal(ch.body.sent, 1, ch.text);
    assert.equal((await req(a, 'POST', '/stream/bot/api/media/clips/channel', { channel: 'nobody_here' })).body.sent, 0);
    assert.equal((await req(a, 'POST', '/stream/bot/api/media/clips/channel', { channel: 'x y' })).status, 400);
});

test('word vote controls, the GIF test when GIPHY is not set up, and the place finder', async () => {
    const { a } = await app();
    const s = await req(a, 'POST', '/stream/bot/api/media/words', { what: 'start', seconds: 30 });
    assert.equal(s.status, 200);
    assert.match(s.body.message, /Word vote open for 30 seconds/);
    assert.equal(s.body.words.open, true);
    assert.equal((await req(a, 'POST', '/stream/bot/api/media/words', { what: 'stop' })).body.words.open, false);
    assert.equal((await req(a, 'POST', '/stream/bot/api/media/words', { what: 'stop' })).status, 409);
    assert.equal((await req(a, 'POST', '/stream/bot/api/media/words', { what: 'explode' })).status, 400);
    const g = await req(a, 'POST', '/stream/bot/api/media/gif', { words: 'cat' });
    assert.equal(g.body.sent, 0);
    assert.match(g.body.message, /not set up/);
    const p = await req(a, 'GET', '/stream/bot/api/media/places?q=Springfield');
    assert.equal(p.body.places[0].timeZone, 'America/Chicago');
    assert.match((await req(a, 'GET', '/stream/bot/api/media/places?q=Atlantis')).body.message, /Nothing found/);
    assert.equal((await req(a, 'GET', '/stream/bot/api/media/places?q=x')).status, 400);
});
