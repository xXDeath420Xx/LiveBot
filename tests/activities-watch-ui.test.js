import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import activitiesRouter from '../dashboard/routes/activities/index.js';
import { signSession } from '../core/activities/discord-auth.js';
import pool from '../utils/db.js';

/*
 * Watch Together in a real browser (owner report 2026-11-21: the host lost control of the player while a film
 * played). The real page code (frontend/activities/src/watch.js, bundled without Discord's SDK) against the real
 * router, a fake Jellyfin and an invented server. While a film is on:
 *   - Space still pauses after the volume slider was touched (the focused slider swallowed it);
 *   - clicking the picture plays/pauses (it did nothing);
 *   - full screen holds the controls (only the picture went full screen: no way to pause there).
 * And framed the way Discord frames an Activity (owner report 2026-11-27): in a short call window the picture
 * covered the controls, and full screen did nothing (the frame is not allowed the Fullscreen API).
 * Needs frontend/activities' own packages (hls.js) and puppeteer's Chrome; skipped without them.
 */

after(() => pool.end().catch(() => {}));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const actModules = path.join(root, 'frontend/activities/node_modules');
const haveFrontend = fs.existsSync(path.join(actModules, 'hls.js'));
let puppeteer = null;
try { puppeteer = (await import('puppeteer')).default; } catch { puppeteer = null; }

const G = '100000000000000001', C = '100000000000000002';
const HOST = { id: '100000000000000011', name: 'Ash', avatar: null };
const ITEM = 'a'.repeat(32), GUID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const cfg = {
    enabled: true, appId: '100000000000000999', clientSecret: 'x', botToken: 'x', publicKey: '', sessionSecret: 's'.repeat(43), siteUrl: 'https://example.invalid', sessionTtlSec: 3600,
    watch: { maxSessions: 2, maxViewers: 10, maxBitrateKbps: 6000, cacheMb: 8, idleEndSec: 120, hostHandoverSec: 60 },
    jellyfin: { base: 'https://jf.invalid', apiKey: 'k'.repeat(32), userId: '' },
};
const media = {
    getItem: async () => ({ id: ITEM, name: 'Film', type: 'Movie', year: 2020, runtimeSec: 600, mediaSourceId: ITEM, image: null, audio: [{ index: 1, label: 'English' }], subtitles: [] }),
    browse: async () => ({ items: [], total: 0, page: 0, pages: 0 }),
    seasons: async () => [], episodes: async () => [],
    startPlayback: async () => ({ playSessionId: 'p', path: `/videos/${GUID}/master.m3u8?DeviceId=d`, runtimeSec: 600, remux: true }),
    stopPlayback: async () => {},
    subtitlePath: (it, i) => `/Videos/${it.id}/${it.mediaSourceId}/Subtitles/${i}/0/Stream.vtt`,
    image: async () => null,
    // A playlist without segments that load: the controls are what is tested, not the picture.
    fetchUpstream: async (rel) => new Response(rel.includes('master.m3u8') ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmain.m3u8?x=1\n'
        : rel.includes('main.m3u8') ? '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:4,\nhls1/main/0.ts?r=0\n#EXT-X-ENDLIST\n' : '', { status: rel.includes('.ts') ? 404 : 200 }),
};

test('the host keeps control while a film plays: Space after the volume slider, clicking the picture, full screen', { skip: !haveFrontend || !puppeteer ? 'needs frontend/activities packages and puppeteer' : false, timeout: 120_000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-watch-ui-'));
    const { buildActivity, bundleScript } = await import('../frontend/activities/build.mjs');
    const dist = await buildActivity({ outDir: path.join(tmp, 'dist'), minify: false });
    const entry = path.join(tmp, 'entry.js');
    fs.writeFileSync(entry, `
        import { openWatch } from ${JSON.stringify(path.join(root, 'frontend/activities/src/watch.js'))};
        import { createApi } from ${JSON.stringify(path.join(root, 'frontend/activities/src/api.js'))};
        const p = new URLSearchParams(location.hash.slice(1));
        const session = p.get('s');
        const ctx = { user: JSON.parse(p.get('u')), session: () => session, reload() {}, openExternal() {} };
        ctx.api = createApi(ctx.session);
        openWatch(document.getElementById('cf-activity'), ctx, { back() {} });`);
    await bundleScript({ entry, outfile: path.join(tmp, 'dist/assets/harness.js') });

    const db = { execute: async (sql) => (sql.includes('cinema_config') ? [[{ guild_id: G, enabled: 1, watch_mode: 'activity', jellyfin_library_id: null, control_role_id: null }]] : [[]]) };
    const controls = [];
    const app = express();
    app.locals.client = { guilds: { cache: { has: (g) => g === G, get: (g) => (g === G ? { members: { fetch: async () => ({ permissions: { has: () => false }, roles: { cache: { has: () => false } } }) } } : undefined) } } };
    app.use((req, res, next) => { if (req.method === 'POST' && req.path === '/activity/api/watch/control') controls.push(req.path); next(); });
    app.get('/activity/harness.html', (req, res) => res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="assets/${dist.css}"><script src="assets/harness.js" defer></script></head><body><div id="cf-activity"></div></body></html>`));
    app.use('/activity/assets', express.static(path.join(tmp, 'dist/assets')));
    app.use('/activity', activitiesRouter({ getCfg: () => cfg, db, media, store: null, startTicker: false }));
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const base = `http://127.0.0.1:${srv.address().port}/activity`;
    // Discord's frame: another origin, and its iframe does not grant fullscreen.
    const outer = express();
    outer.get('/outer.html', (req, res) => res.type('html').send(`<!doctype html><html><head><style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style></head><body><iframe id="f" allow="autoplay; encrypted-media"></iframe><script>document.getElementById('f').src = ${JSON.stringify(base)} + '/harness.html' + location.hash;</script></body></html>`));
    const outerSrv = outer.listen(0, '127.0.0.1');
    await new Promise((r) => outerSrv.once('listening', r));
    const outerBase = `http://127.0.0.1:${outerSrv.address().port}`;
    const session = signSession({ user: HOST, instance: { instanceId: `i-100000000000000009-gc-${G}-${C}`, guildId: G, channelId: C }, cfg });
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
        const r = await fetch(`${base}/api/watch/play`, { method: 'POST', headers: { Authorization: `Bearer ${session}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ itemId: ITEM }) });
        assert.equal(r.status, 200);
        const page = await browser.newPage();
        await page.setViewport({ width: 1024, height: 600 });
        await page.goto(`${base}/harness.html#s=${encodeURIComponent(session)}&u=${encodeURIComponent(JSON.stringify(HOST))}`);
        await page.waitForSelector('.controls .ctl:not([disabled])', { timeout: 20_000 });
        const shownPaused = () => page.evaluate(() => document.querySelector('.controls .ctl').getAttribute('aria-label') === 'Play');
        const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100); } return false; };
        assert.equal(await shownPaused(), false, 'the film is playing');

        // 1. The volume slider touched, then Space.
        const vol = await (await page.$('.vol')).boundingBox();
        await page.mouse.click(vol.x + vol.width * 0.6, vol.y + vol.height / 2);
        assert.equal(await page.evaluate(() => document.activeElement?.className), 'vol', 'the slider has the focus');
        let n = controls.length;
        await page.keyboard.press('Space');
        assert.ok(await until(async () => controls.length > n && await shownPaused()), 'Space paused the film for everyone');

        // 2. Clicking the picture plays it again.
        const pic = await (await page.$('video')).boundingBox();
        n = controls.length;
        await page.mouse.click(pic.x + pic.width / 2, pic.y + pic.height / 2);
        assert.ok(await until(async () => controls.length > n && !(await shownPaused())), 'clicking the picture played it');

        // 3. Full screen keeps the controls, and they work there.
        const fsb = await (await page.$('.controls [aria-label="Full screen"]')).boundingBox();
        await page.mouse.click(fsb.x + fsb.width / 2, fsb.y + fsb.height / 2);
        assert.ok(await until(() => page.evaluate(() => !!document.fullscreenElement)), 'full screen');
        assert.equal(await page.evaluate(() => !!document.fullscreenElement.querySelector('.controls .ctl')), true, 'the controls are in full screen');
        const play = await (await page.$('.controls .ctl')).boundingBox();
        n = controls.length;
        await page.mouse.click(play.x + play.width / 2, play.y + play.height / 2);
        assert.ok(await until(async () => controls.length > n && await shownPaused()), 'Pause works in full screen');

        // 4. Framed like Discord, in a short call window. The picture is given a film's size (a 1920x1080 poster:
        //    the fake playlist has no picture) and must not cover the controls or push them out of the window.
        const framed = await browser.newPage();
        await framed.setViewport({ width: 780, height: 440 });
        await framed.goto(`${outerBase}/outer.html#s=${encodeURIComponent(session)}&u=${encodeURIComponent(JSON.stringify(HOST))}`);
        const frame = await (await framed.$('#f')).contentFrame();
        await frame.waitForSelector('.controls .ctl:not([disabled])', { timeout: 20_000 });
        await frame.evaluate(() => { const c = document.createElement('canvas'); c.width = 1920; c.height = 1080; document.querySelector('video').poster = c.toDataURL(); });
        await frame.waitForFunction(() => document.querySelector('video').getBoundingClientRect().height > 0);
        await sleep(300);
        const reachable = () => frame.evaluate(() => [...document.querySelectorAll('.controls > button, .controls > input, .controls > select')]
            .filter((e) => !e.hidden && e.getClientRects().length)
            .map((e) => {
                const b = e.getBoundingClientRect();
                const top = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
                return { name: e.getAttribute('aria-label'), ok: !!top && (top === e || e.contains(top)) && b.bottom <= innerHeight + 0.5 };
            }));
        for (const c of await reachable()) assert.ok(c.ok, `${c.name} can be clicked in a short framed window`);

        // 5. Full screen there: the frame refuses the API, so the player fills the Activity window, controls included.
        assert.equal(await frame.evaluate(() => document.fullscreenEnabled), false, 'the frame refuses real full screen');
        await frame.click('.controls [aria-label="Full screen"]');
        const filling = () => frame.evaluate(() => document.querySelector('.watch').classList.contains('filling'));
        assert.ok(await until(filling), 'the player fills the Activity window');
        assert.equal(await frame.evaluate(() => document.querySelector('.w-bar').getClientRects().length), 0, 'the bar steps aside');
        for (const c of await reachable()) assert.ok(c.ok, `${c.name} can be clicked while the player fills the window`);
        assert.ok(await frame.$('.controls [aria-label="Exit full screen"]'), 'the button says how to get back');
        await framed.keyboard.press('Escape');
        assert.ok(await until(async () => !(await filling())), 'Escape brings the bar and the panel back');
    } finally {
        await browser.close();
        srv.close();
        outerSrv.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
