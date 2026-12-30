import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { createHelix, HelixError } from '../core/stream-bot/helix.js';
import { createMediaRouter } from '../dashboard/routes/studio-web-media.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { openPage, renderPage, ROOT } from './fixtures/page-script.js';

/*
 * MKT-38: the upright (tall) video file of a clip, from the Clips page and from Highlights. Twitch makes the file; the page only leads
 * to its address. No database, no Twitch, no network beyond 127.0.0.1.
 */
const OWN = '900000001';
const CLIP = 'BraveClipExample-1_a';
const FILE = (shape) => `https://clips.example/${shape}.mp4?sig=abc&token=x%7By`;

function helixWith(answer, { need = [] } = {}) {
    const calls = [];
    const helix = createHelix({
        clientId: 'cid',
        auth: { token: async (pid, o = {}) => { need.push(...(o.need || [])); return { token: 'tok', userId: OWN }; } },
        fetchImpl: async (url, init) => { calls.push([init.method, String(url)]); return { ok: answer.status < 400, status: answer.status, json: async () => answer.body }; },
    });
    return { helix, calls, need };
}

test('the files of a clip: asked for as the streamer, on their own channel, with the permission they already gave for clips', async () => {
    const t = helixWith({ status: 200, body: { data: [{ clip_id: 'OtherClip', landscape_download_url: FILE('no') }, { clip_id: CLIP, landscape_download_url: FILE('wide'), portrait_download_url: FILE('upright') }] } });
    assert.deepEqual(await t.helix.clipFiles(1, CLIP), { wide: FILE('wide'), upright: FILE('upright') });
    assert.deepEqual(t.need, ['channel:manage:clips']);
    const [method, url] = t.calls[0];
    const u = new URL(url);
    assert.deepEqual([method, u.pathname, u.searchParams.get('editor_id'), u.searchParams.get('broadcaster_id'), u.searchParams.get('clip_id')], ['GET', '/helix/clips/downloads', OWN, OWN, CLIP]);
});

test('a file Twitch does not have is null; anything that is not a web address is no file; an unknown clip is said', async () => {
    const one = helixWith({ status: 200, body: { data: [{ clip_id: CLIP, landscape_download_url: FILE('wide'), portrait_download_url: null }] } });
    assert.deepEqual(await one.helix.clipFiles(1, CLIP), { wide: FILE('wide'), upright: null });
    const odd = helixWith({ status: 200, body: { data: [{ clip_id: CLIP, landscape_download_url: 'javascript:alert(1)', portrait_download_url: 7 }] } });
    assert.deepEqual(await odd.helix.clipFiles(1, CLIP), { wide: null, upright: null });
    await assert.rejects(helixWith({ status: 200, body: { data: [] } }).helix.clipFiles(1, CLIP), (e) => e instanceof HelixError && e.status === 404);
});

// ── the address behind the button ──

async function open(clipFiles, url, { user = { id: '100000000000000999', username: 'juniper' }, sb, limits } = {}) {
    const eng = createViewEngine({ viewsDir: path.join(ROOT, 'dashboard/views'), publicDir: path.join(ROOT, 'dashboard/public'), cache: false });
    const app = express();
    app.engine('ejs', (f, o, cb) => { try { cb(null, eng.renderFile(f, o)); } catch (e) { cb(e); } });
    app.set('views', path.join(ROOT, 'dashboard/views')); app.set('view engine', 'ejs');
    app.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; next(); });
    app.use(createMediaRouter({ limits, getSb: async () => (sb === undefined ? { store: { ensureProfile: async () => ({ id: 7 }) }, helix: { clipFiles } } : sb) }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const get = async (p) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { redirect: 'manual' });
        const html = await r.text();
        const button = html.match(/<div class="cf-error-actions">\s*<a href="([^"]*)"[^>]*>([^<]*)<\/a>/);
        return { status: r.status, to: r.headers.get('location'), cache: r.headers.get('cache-control'), title: html.match(/<h1[^>]*>([^<]*)</)?.[1] || null, text: html.match(/<p class="cf-error-msg">([^<]*)</)?.[1] || null, button: button && [button[1].replaceAll('&amp;', '&'), button[2]] };
    };
    try { return Array.isArray(url) ? [await get(url[0]), await get(url[1])] : await get(url); } finally { server.closeAllConnections?.(); server.close(); }
}
const link = (shape, id = CLIP) => `/stream/bot/api/media/clips/file?id=${id}&shape=${shape}`;

test('the button leads on to the file at Twitch, upright or wide, and nothing is kept', async () => {
    const asked = [];
    const files = async (...a) => { asked.push(a); return { wide: FILE('wide'), upright: FILE('upright') }; };
    const up = await open(files, link('upright'));
    assert.deepEqual([up.status, up.to, up.cache], [302, FILE('upright'), 'no-store']);
    assert.equal((await open(files, link('wide'))).to, FILE('wide'));
    assert.deepEqual(asked, [[7, CLIP], [7, CLIP]]);
});

test('no upright file: how to make one, and the wide one instead; no file at all: Twitch is still busy', async () => {
    const none = await open(async () => ({ wide: FILE('wide'), upright: null }), link('upright'));
    assert.deepEqual([none.status, none.title, none.button], [409, 'No upright version of this clip', [link('wide'), 'Download the wide version']]);
    assert.match(none.text, /Clips Manager in your Creator Dashboard/);
    const soon = await open(async () => ({ wide: null, upright: null }), link('upright'));
    assert.deepEqual([soon.status, soon.title, soon.button], [409, 'Twitch is still making this clip', [link('upright'), 'Try again']]);
});

test('every refusal is a page with a sentence and the button that helps', async () => {
    const fail = (code, status) => async () => { throw Object.assign(new Error('no'), { code, status }); };
    for (const code of ['missing_scope', 'no_grant', 'needs_reauth']) {
        const r = await open(fail(code), link('upright'));
        assert.deepEqual([r.status, r.title, r.button], [409, 'Twitch has to be reconnected first', ['/stream/bot/connections', 'Connections']], code);
    }
    assert.deepEqual((await open(fail('helix', 404), link('upright'))).title, 'Twitch does not have this clip');
    const down = await open(fail('twitch_down', 500), link('wide'));
    assert.deepEqual([down.status, down.title, down.button], [502, 'Twitch did not answer', [link('wide'), 'Try again']]);
    let asked = 0;
    const bad = await open(async () => { asked++; }, link('upright', '%3Cb%3E'));
    assert.deepEqual([bad.status, bad.title, asked], [404, 'That is not a clip', 0]);
    assert.equal((await open(null, link('upright'), { sb: null })).status, 503);
    const [, second] = await open(async () => ({ wide: FILE('wide'), upright: FILE('upright') }), [link('upright'), link('upright')], { limits: { file: 1 } });
    assert.deepEqual([second.status, second.title], [429, 'Too many downloads at once']);
    const out = await open(null, link('upright'), { user: null });
    assert.deepEqual([out.status, out.to.startsWith('/auth/discord')], [302, true]);
});

// ── the pages ──

test('Clips: every clip has the button; it opens in a new tab', async () => {
    const page = await openPage({
        view: 'studio-web-clips', locals: { limits: {}, who: {}, pasted: { off: 'Nobody' }, picks: { featured: 'Featured' }, page: {} }, scripts: ['studio-web/common.js', 'studio-web/clips.js'],
        routes: {
            'GET /stream/bot/api/media': { ok: true, settings: { shoutout: {}, autoClip: { emotes: [] }, pasted: 'off' }, overlays: [], autoClips: { recent: [] }, twitch: { login: 'maplehollow_tv' }, permissions: { autoClip: { ok: true } } },
            'GET /stream/bot/api/media/clips?': { ok: true, clips: [{ id: CLIP, title: 'That jump', views: 12, durationSec: 28, createdAt: '2026-12-01T20:00:00Z', url: `https://clips.twitch.tv/${CLIP}` }], cursor: null },
        },
    });
    const a = page.$$('#cl-rows a').find((x) => x.textContent === 'Download upright');
    assert.deepEqual([a.getAttribute('href'), a.getAttribute('target'), a.getAttribute('rel')], [`/stream/bot/api/media/clips/file?shape=upright&id=${CLIP}`, '_blank', 'noopener']);
    assert.match(page.text('body'), /Download upright opens the tall video that Twitch makes of a clip for phones/);
});

test('Highlights: a moment with a clip has the button, and a clip made just now gets it too', async () => {
    const at = '2026-12-01T20:00:00Z';
    const moment = (o) => ({ id: 5, rank: 1, at, offsetS: 60, clock: '0:01:00', score: 9, reasons: [{ kind: 'chat', label: 'Busy chat' }], watchUrl: null, vodOffset: 60, canClip: true, ...o });
    const locals = (moments) => ({ page: {}, ready: true, running: true, settings: { enabled: true }, streams: [], hasTwitch: true, hasKick: false, hasGrant: true, clipScope: true, clipScopeName: 'x', moments,
        current: { id: 3, platform: 'twitch', state: 'ranked', startedAt: at, endedAt: at, vodId: '9', channelLogin: 'maplehollow_tv' } });
    const streams = [{ id: 3, platform: 'twitch', state: 'ranked', startedAt: at, endedAt: at }];
    const html = await renderPage('stream-bot/highlights', { ...locals([moment({ clipId: CLIP, clipUrl: `https://clips.twitch.tv/${CLIP}`, canClip: false })]), streams });
    assert.ok(html.includes(`href="/stream/bot/api/media/clips/file?shape=upright&amp;id=${CLIP}"`) && html.includes('>Download upright</a>'));
    const page = await openPage({
        view: 'stream-bot/highlights', locals: { ...locals([moment({})]), streams }, scripts: ['sb-highlights.js'],
        routes: { 'POST /stream/bot/api/highlights/5/clip': { ok: true, clipId: CLIP, clipUrl: `https://clips.twitch.tv/${CLIP}`, clipEditUrl: null, existing: false } },
    });
    assert.equal(page.$$('a').some((a) => a.textContent === 'Download upright'), false);
    await page.click(page.$('[data-hl-clip="5"]'));
    const a = page.$$('a').find((x) => x.textContent === 'Download upright');
    assert.deepEqual([a.getAttribute('href'), a.getAttribute('target')], [`/stream/bot/api/media/clips/file?shape=upright&id=${CLIP}`, '_blank']);
});
