// The Restream page (/stream): the address OBS is told to use, the presets, and one name for it everywhere (2026-12-29: it gave an
// address behind Cloudflare that cannot take a stream, two presets were addresses that do not exist, and it had three names).
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import pool from '../utils/db.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import * as demo from '../scripts/site-shots/demo-data.mjs';
import { ingestServer } from '../dashboard/routes/stream.js';
import { PLATFORMS } from '../dashboard/services/stream-platforms.js';
import { validateDestinationInput } from '../dashboard/services/stream-store.js';
import { getGuide } from '../dashboard/content/guides/index.js';
import { realDialog } from './fixtures/dialog.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
after(async () => { await pool.end().catch(() => {}); });

const page = () => engine.renderFile(path.join(views, 'stream.ejs'), {
    user: demo.user, uiTheme: 'dark', uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 't', clientId: demo.BOT_ID, settings: {}, _locals: {},
    isGuest: false, ingestUrl: `${ingestServer({})}/cf_test`, streamKey: 'cf_test', destinations: [], platforms: PLATFORMS, messages: true,
    connections: [], connectable: [], notice: { ok: null, error: null, platform: null },
});

test('OBS gets a host name of its own, not the website\'s; the environment setting wins', async () => {
    const { host, hostname, port, protocol, pathname } = new URL(ingestServer({}));
    assert.deepEqual([protocol, port, pathname], ['rtmp:', '1936', '/live']);
    assert.notEqual(hostname, 'certifriedmultitool.com', 'the site\'s own name goes through Cloudflare, which does not pass RTMP on');
    assert.equal(ingestServer({ STREAM_PUBLIC_HOST: 'rtmp.example.org', STREAM_RTMP_PORT: '1999' }), 'rtmp://rtmp.example.org:1999/live');
    assert.match(await page(), new RegExp(`<input id="ingestUrl"[^>]* value="rtmp://${host.replaceAll('.', '\\.')}/live">`));
});

test('a preset fills in an address, or says where the streamer finds their own', () => {
    for (const [id, p] of Object.entries(PLATFORMS)) {
        if (id === 'custom') continue;
        const form = { platform: id, name: 'x', rtmp_url: p.rtmpUrl };
        if (p.addressHint) {
            assert.equal(p.rtmpUrl, '', `${id}: no made-up address next to the line`);
            assert.match(p.addressHint, /your own server address.*copy/s, id);
        } else assert.equal(validateDestinationInput(form, 0).ok, true, id);
    }
    assert.ok(PLATFORMS.tiktok.addressHint && PLATFORMS.twitter.addressHint);
});

test('choosing TikTok or X empties the address and shows the line; Twitch fills it in again', async () => {
    const { parseHTML } = await import('linkedom');
    const { window, document } = parseHTML((await page()).replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/g, ''));
    const ctx = vm.createContext({ window, document, fetch: async () => ({ ok: false }), location: { search: '' }, history: {}, navigator: {}, URLSearchParams, setInterval() {}, setTimeout() {}, console });
    window.__PLATFORMS__ = PLATFORMS;
    vm.runInContext(fs.readFileSync(path.join(root, 'dashboard/public/js/stream.js'), 'utf8'), ctx);
    const $ = (s) => document.querySelector(s);
    const choose = (platform) => {
        Object.defineProperty($('#platformSel'), 'value', { value: platform, configurable: true });
        $('#platformSel').dispatchEvent(new window.Event('change'));
        return { url: $('#rtmpUrl').value, hint: $('#addressHint').style.display === 'none' ? null : $('#addressHint').textContent, help: $('#helpUrl').getAttribute('href') };
    };
    assert.deepEqual(choose('tiktok'), { url: '', hint: PLATFORMS.tiktok.addressHint, help: PLATFORMS.tiktok.helpUrl });
    assert.deepEqual(choose('twitch'), { url: PLATFORMS.twitch.rtmpUrl, hint: null, help: PLATFORMS.twitch.helpUrl });
    assert.deepEqual(choose('twitter'), { url: '', hint: PLATFORMS.twitter.addressHint, help: PLATFORMS.twitter.helpUrl });
});

/** The page with its script and one destination, and a server that remembers what it was sent. */
async function openPage(answer = () => ({ ok: true })) {
    const { parseHTML } = await import('linkedom');
    const { window, document } = parseHTML((await page()).replace(/<script\b[^>]*\bsrc=[^>]*><\/script>/g, ''));
    const sent = [];
    const own = { id: 7, platform: 'twitch', name: 'My Twitch', enabled: 1, resolution: 'static', dest_stream_key: '••••5678' };
    const fetch = async (url, { method = 'GET', body } = {}) => {
        if (method !== 'GET') sent.push([method, url, body ? JSON.parse(body) : null]);
        const { status = 200, ...json } = method !== 'GET' ? answer(url) : url.endsWith('/destinations') ? { destinations: [own] } : { status: 404 };
        return { ok: status < 400, status, json: async () => json };
    };
    const ctx = vm.createContext({ window, document, fetch, location: { search: '', reload() {} }, history: {}, navigator: {}, URLSearchParams, setInterval() {}, setTimeout() {}, console, Date });
    window.__PLATFORMS__ = PLATFORMS;
    const d = realDialog(window, ctx);
    vm.runInContext(fs.readFileSync(path.join(root, 'dashboard/public/js/stream.js'), 'utf8'), ctx);
    await d.settle();
    const $ = (s) => document.querySelector(s);
    return { d, sent, $, document, own, click: (s) => d.fire($(s), 'click') };
}
const KEY = 'live_aaaaaaaaaaaaaaaa';

test('a stream key is typed covered, starts empty, and stands nowhere on the page afterwards (29 December 2026: prompt(), in clear letters)', async () => {
    const p = await openPage();
    await p.click('.dest-actions [title="Edit stream key"]');
    assert.equal(p.d.title(), 'Replace the stream key of My Twitch');
    assert.deepEqual([p.d.field().type, p.d.field().value, p.d.field().getAttribute('autocomplete')], ['password', '', 'new-password']);
    await p.d.type(` ${KEY} `);
    await p.d.press('Save the key');
    assert.deepEqual(p.sent, [['PATCH', '/stream/api/destinations/7', { dest_stream_key: KEY }]]);
    assert.equal(p.$('#toast-host').textContent, 'Stream key saved');
    assert.equal(p.document.toString().includes(KEY), false);
    assert.match(p.$('.dest-sub').textContent, /Twitch · ••••5678$/);

    const refused = await openPage(() => ({ status: 400, error: 'That did not fit.' }));
    await refused.click('.dest-actions [title="Edit stream key"]');
    await refused.d.type(KEY);
    await refused.d.press('Save the key');
    assert.equal(refused.$('#toast-host').textContent, 'That did not fit.', 'it does not say "saved" when it is not');
    await refused.click('.dest-actions [title="Edit stream key"]');
    await refused.d.press('Go back');
    assert.equal(refused.sent.length, 1);
});

test('the other keys of the page are covered too: the one of a new destination, your own, and a new one', async () => {
    const p = await openPage(() => ({ ok: true, streamKey: 'cf_new' }));
    for (const id of ['destKey', 'streamKey']) assert.deepEqual([p.$(`#${id}`).type, p.$(`#${id} + button`).textContent], ['password', 'Show'], id);
    assert.equal(p.$('#destKey').value || '', '');
    await p.d.fire(p.$('#streamKey + button'), 'click');
    assert.deepEqual([p.$('#streamKey').type, p.$('#streamKey').value], ['text', 'cf_test']);
    await p.d.fire(p.$('#streamKey + button'), 'click');
    await p.click('#regenKey');
    assert.deepEqual([p.d.title(), p.d.buttons()], ['Make a new stream key?', ['Keep this one', 'Make a new key']]);
    await p.d.press('Make a new key');
    assert.deepEqual([p.sent.at(-1).slice(0, 2), p.$('#streamKey').value, p.$('#streamKey').type], [['POST', '/stream/api/key/regenerate'], 'cf_new', 'password']);
    assert.equal(p.$('#toast-host').textContent.includes('cf_new'), false);
});

test('a destination goes only after the question', async () => {
    const p = await openPage();
    await p.click('.dest-actions [title="Delete"]');
    assert.deepEqual([p.d.title(), p.d.buttons()], ['Delete My Twitch?', ['Keep it', 'Delete the destination']]);
    await p.d.press('Keep it');
    assert.deepEqual(p.sent, []);
    await p.click('.dest-actions [title="Delete"]');
    await p.d.press('Delete the destination');
    assert.deepEqual(p.sent, [['DELETE', '/stream/api/destinations/7', null]]);
});

test('it is called Restream wherever people read about it, and there is a guide', async () => {
    assert.match(await page(), /<h1 class="page-title">Restream<\/h1>/);
    assert.equal(getGuide('restream')?.area, 'streams');
    const texts = [];
    for (const dir of ['dashboard/views', 'dashboard/content', 'dashboard/public/js']) {
        for (const f of fs.readdirSync(path.join(root, dir), { recursive: true })) if (/\.(ejs|js)$/.test(String(f))) texts.push(`${dir}/${f}`);
    }
    // multicast-dns is the network library Studio finds lights with; stream-tools.js has the addresses of other tools' pages.
    const old = texts.filter((f) => f !== 'dashboard/content/compare/stream-tools.js' && /multicast(?!-dns)|multistream/i.test(fs.readFileSync(path.join(root, f), 'utf8')));
    assert.deepEqual(old, []);
});
