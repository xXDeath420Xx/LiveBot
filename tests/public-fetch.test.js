/* Addresses people type are fetched from public hosts only (utils/safe-fetch.js publicFetch): news feeds, /emoji add, the welcome card's background. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { publicFetch } from '../utils/safe-fetch.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const net = (answers, asked = []) => ({
    asked, resolver: async (h) => [{ address: /^(127|10)\./.test(h) ? h : h === 'inside.example' ? '127.0.0.1' : '8.8.8.8', family: 4 }],
    transport: async ({ url, headers }) => { asked.push([url.href, headers['User-Agent']]); const a = answers[url.href] || { status: 404 }; return { status: a.status ?? 200, headers: a.headers || {}, body: Readable.from([a.body || Buffer.alloc(0)]) }; },
});

test('a public file comes back like fetch; a refusal is an answer; compressed text is unpacked', async () => {
    const n = net({ 'https://a.example/f': { body: Buffer.from('<rss/>'), headers: { 'content-type': 'application/xml' } }, 'https://a.example/no': { status: 403 }, 'https://a.example/z': { body: zlib.gzipSync('hello'), headers: { 'content-encoding': 'gzip' } } });
    const r = await publicFetch('https://a.example/f', { ...n, headers: { 'User-Agent': 'Reader' } });
    assert.deepEqual([r.ok, r.status, r.headers.get('Content-Type'), await r.text(), new Uint8Array(await r.arrayBuffer()).length], [true, 200, 'application/xml', '<rss/>', 6]);
    assert.equal(n.asked[0][1], 'Reader');
    assert.deepEqual(await publicFetch('https://a.example/no', n).then((x) => [x.ok, x.status]), [false, 403]);
    assert.equal(await publicFetch('https://a.example/z', n).then((x) => x.text()), 'hello');
});

test('our own machine is never asked: not by address, not by a name that points at it, not by a redirect', async () => {
    const n = net({ 'https://a.example/jump': { status: 302, headers: { location: 'http://127.0.0.1:3011/' } }, 'https://a.example/hop': { status: 302, headers: { location: 'https://inside.example/' } } });
    for (const u of ['http://127.0.0.1:3011/', 'http://10.0.0.5/', 'http://localhost/', 'https://inside.example/', 'file:///etc/passwd', 'https://a.example/jump', 'https://a.example/hop']) await assert.rejects(publicFetch(u, n), u);
    assert.deepEqual(n.asked.map(([u]) => u), ['https://a.example/jump', 'https://a.example/hop']);
});

test('a file over the limit is refused, unpacked size included', async () => {
    const n = net({ 'https://a.example/big': { body: Buffer.alloc(5000) }, 'https://a.example/bomb': { body: zlib.gzipSync(Buffer.alloc(500_000)), headers: { 'content-encoding': 'gzip' } } });
    await assert.rejects(publicFetch('https://a.example/big', { ...n, maxBytes: 1000 }), /larger/);
    await assert.rejects(publicFetch('https://a.example/bomb', { ...n, maxBytes: 10_000 }), /unpacked/);
});

test('the welcome card reads our own uploads from the disk and fetches the rest under the same rules', async () => {
    const { cardPicture } = await import('../core/greeting-manager.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cards-')); fs.writeFileSync(path.join(dir, 'welcome_1.png'), 'PNG'); fs.writeFileSync(path.join(dir, '..', 'not-for-you.txt'), 'x');
    const got = []; const opts = { site: 'https://site.example', uploads: dir, get: async (u) => { got.push(u); return { ok: true, status: 200, buffer: Buffer.from('web') }; } };
    assert.equal(String(await cardPicture('https://site.example/uploads/welcome_1.png', opts)), 'PNG');
    assert.equal(String(await cardPicture('https://site.example/uploads/..%2Fnot-for-you.txt', opts)), 'web', 'not a file name of ours: asked over the web');
    assert.equal(String(await cardPicture('https://other.example/uploads/welcome_1.png', opts)), 'web');
    await assert.rejects(cardPicture('/etc/passwd', opts)); assert.equal(got.length, 2);
    fs.rmSync(dir, { recursive: true }); fs.rmSync(path.join(path.dirname(dir), 'not-for-you.txt'));
});

test('the three places use it', () => {
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(read('core/game-patch-watcher-manager.js'), /fetchFeed\(url, \{ fetchImpl = publicFetch \}/);
    assert.match(read('commands/tools/emoji.js'), /res = await publicFetch\(url/); assert.doesNotMatch(read('commands/tools/emoji.js'), /[^c]fetch\(url, \{ redirect/);
    assert.match(read('core/greeting-manager.js'), /loadImage\(await cardPicture\(backgroundUrl\)\)/);
});
