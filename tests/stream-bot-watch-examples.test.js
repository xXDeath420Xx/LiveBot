import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { openPage } from './fixtures/page-script.js';
import { createWatchStore, watchDir, momentName, NORMAL } from '../core/stream-bot/watch/frames.js';
import { createWatchExamplesRouter } from '../dashboard/routes/stream-bot-watch-examples.js';

/*
 * The Game watcher's saved pictures on its page (SBOT-31): they could be saved from chat, but not looked at or taken out again, so one
 * wrong example kept it guessing wrong. A temporary folder: nothing touches real pictures.
 */
const jpeg = (fill) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, fill)]);
function folder() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbw-ex-'));
    const put = (pid, label, name, fill = 1) => { const d = path.join(watchDir(pid, dir), 'examples', label); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, name), jpeg(fill)); };
    put(7, 'cart_hit', '1766000000000-1001.jpg', 1);
    put(7, 'cart_hit', '1766000005000-1002.jpg', 2);
    put(7, 'not_cart_hit', '1766000009000-1003.jpg');
    put(7, NORMAL, '1766000001000-1004.jpg');
    put(8, 'cart_hit', '1766000000000-1005.jpg', 9);
    fs.writeFileSync(path.join(watchDir(7, dir), 'secret.txt'), 'x');
    return { dir, store: createWatchStore({ dir }), clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
async function ask(store, method, url, { user = { id: '100000000000000999' }, profile = 7 } = {}) {
    const app = express();
    app.use((req, res, next) => { req.isAuthenticated = () => !!user; req.user = user; next(); });
    app.use('/', createWatchExamplesRouter({ store, getSb: async () => ({ store: { ensureProfile: async () => ({ id: profile }) } }) }));
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
        const r = await fetch(`http://127.0.0.1:${srv.address().port}/stream/bot/api/watch/examples${url}`, { method });
        const buf = Buffer.from(await r.arrayBuffer());
        return { status: r.status, type: r.headers.get('content-type'), buf, body: /json/.test(r.headers.get('content-type') || '') ? JSON.parse(buf) : null };
    } finally { srv.close(); }
}

test('the pictures of each moment are listed, shown and taken out one by one or all at once', async () => {
    const f = folder();
    try {
        const all = (await ask(f.store, 'GET', '')).body;
        assert.deepEqual(all.moments, [{ label: 'cart_hit', name: 'cart_hit', count: 2 }, { label: 'not_cart_hit', name: 'Not cart_hit (look-alikes)', count: 1 }, { label: '_normal', name: 'Ordinary play', count: 1 }]);
        assert.deepEqual((await ask(f.store, 'GET', '/cart_hit')).body.files, ['1766000005000-1002.jpg', '1766000000000-1001.jpg'], 'newest first');
        const pic = await ask(f.store, 'GET', '/cart_hit/1766000005000-1002.jpg');
        assert.deepEqual([pic.status, pic.type, pic.buf.equals(jpeg(2))], [200, 'image/jpeg', true]);
        assert.equal((await ask(f.store, 'DELETE', '/cart_hit/1766000005000-1002.jpg')).status, 200);
        assert.equal((await ask(f.store, 'DELETE', '/cart_hit/1766000005000-1002.jpg')).status, 404, 'gone already');
        assert.equal((await f.store.summary(7)).labels.cart_hit, 1);
        assert.equal((await ask(f.store, 'DELETE', '/cart_hit')).status, 200);
        assert.deepEqual((await ask(f.store, 'GET', '')).body.moments.map((m) => m.label), ['not_cart_hit', '_normal']);
        assert.equal((await f.store.summary(8)).labels.cart_hit, 1, 'another streamer\'s pictures stay');
    } finally { f.clean(); }
});

test('nothing outside the folder can be read or removed, and nobody signed out gets anything', async () => {
    const f = folder();
    try {
        for (const url of ['/cart_hit/..%2F..%2Fsecret.txt', '/..%2F..%2Fsecret/1766000000000-1001.jpg', '/cart_hit/secret.txt', '/CART/1766000000000-1001.jpg']) {
            for (const m of ['GET', 'DELETE']) assert.equal((await ask(f.store, m, url)).status, 404, `${m} ${url}`);
        }
        assert.equal((await ask(f.store, 'DELETE', '/..')).status, 404);
        assert.ok(fs.existsSync(path.join(watchDir(7, f.dir), 'secret.txt')));
        for (const [m, url] of [['GET', ''], ['GET', '/cart_hit'], ['GET', '/cart_hit/1766000000000-1001.jpg'], ['DELETE', '/cart_hit'], ['DELETE', '/cart_hit/1766000000000-1001.jpg']]) assert.equal((await ask(f.store, m, url, { user: null })).status, 401);
        assert.equal(momentName('cart_hit'), 'cart_hit');
    } finally { f.clean(); }
});

test('the page: show the pictures, remove one, start the moment again', async () => {
    const files = Array.from({ length: 30 }, (_, i) => `17660000000${String(i).padStart(2, '0')}-1.jpg`);
    const needs = { moment: 8, normal: 10 };
    let moments = [{ label: 'cart_hit', name: 'cart_hit', count: 30 }, { label: '_normal', name: 'Ordinary play', count: 4 }];
    const p = await openPage({ view: 'stream-bot/_watch-overlay-settings', scripts: ['stream-bot-overlay-watch-edit.js'], locals: { c: { source: '', x: 0, y: 0, w: 100, h: 100, everyMs: 1000, width: 384, obsPort: 4455, detect: false, threshold: 0.05, cooldownSec: 8 }, _e: String, url: 'https://example.com/x', summary: null },
        prepare: (d) => { for (const id of ['sbw-ex-status', 'sbw-examples']) { const n = d.createElement('div'); n.id = id; d.body.appendChild(n); } },
        routes: { 'GET /stream/bot/api/watch/examples/cart_hit': { ok: true, files: [...files] }, 'GET /stream/bot/api/watch/examples': () => ({ ok: true, moments, needs }), 'DELETE /stream/bot/api/watch/examples/cart_hit': { ok: true } } });
    const rows = () => p.$$('#sbw-examples > .cf-row');
    assert.match(rows()[1].textContent, /Ordinary play4 pictures\. It needs at least 10/);
    const [show, again] = rows()[0].querySelectorAll('.cf-row-control button');
    await p.click(show);
    assert.equal(rows()[0].querySelectorAll('img').length, 24, 'a page at a time');
    await p.click(rows()[0].querySelector('.sbw-pics-more button'));
    assert.equal(rows()[0].querySelectorAll('img').length, 30);
    await p.click(rows()[0].querySelector('li button'));
    assert.equal(p.fetched.at(-1).url, `/stream/bot/api/watch/examples/cart_hit/${files[0]}`);
    assert.deepEqual([rows()[0].querySelectorAll('img').length, rows()[0].querySelector('.cf-row-desc').textContent], [29, '29 pictures.']);
    moments = moments.slice(1);
    await p.click(again);
    assert.match(p.confirms.at(-1), /Remove all 29 pictures of cart_hit/);
    assert.equal(rows().length, 1);
});
