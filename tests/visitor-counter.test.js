/* Cloudflare's visitor counter may run on the public pages and nowhere else (dashboard/config/visitor-counter.js), and the privacy page says so. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { counterHeaders, counterSource, COUNTER_SOURCE } from '../dashboard/config/visitor-counter.js';

const read = (f) => fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', f), 'utf8');

test('the public pages may load the counter and name themselves to this site; pages with private addresses may not', async () => {
    const app = express();
    app.use(helmet({ contentSecurityPolicy: { directives: { scriptSrc: ["'self'", counterSource] } } }), counterHeaders, (_req, res) => res.send('ok'));
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const get = async (p, method = 'GET') => { const r = await fetch(`http://127.0.0.1:${s.address().port}${p}`, { method }); return [/script-src ([^;]*)/.exec(r.headers.get('content-security-policy'))[1].includes(COUNTER_SOURCE), r.headers.get('referrer-policy')]; };
    for (const p of ['/', '/docs', '/docs/', '/docs/guides/getting-started', '/studio/faq?x=1', '/compare']) assert.deepEqual(await get(p), [true, 'same-origin'], p);
    for (const p of ['/dashboard', '/home', '/manage/100000000000000001', '/stream', '/stream/bot', '/stream/bot/overlay/alerts/a-private-key', '/stream/bot/dock/chat', '/studio/web', '/studio/web/editors/accept/CODE',
        '/vault', '/vault/in/token', '/settings/sign-ins', '/cards/view/token', '/docs/guides/not-a-guide', '/privacy/me', '//docs', '/DOCS']) assert.deepEqual(await get(p), [false, 'no-referrer'], p);
    assert.deepEqual(await get('/', 'POST'), [false, 'no-referrer']);
    s.close();
});

test('Cloudflare is told to add nothing to any other page, whatever that page says about caching; files and data are left alone', async () => {
    const app = express();
    app.use(counterHeaders);
    app.get('/raw', (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html', 'cache-control': 'private' }); res.end('<p>x'); });
    app.get('/data', (_req, res) => res.set('Cache-Control', 'no-store').json({ ok: true }));
    app.get('/file.css', (_req, res) => res.type('css').set('Cache-Control', 'public, max-age=60').send('a{}'));
    app.use((req, res) => { if (req.query.cache) res.set('Cache-Control', String(req.query.cache)); res.status(req.query.status ? Number(req.query.status) : 200).send('<p>ok'); });
    const s = http.createServer(app); await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const cache = async (p, method = 'GET') => (await fetch(`http://127.0.0.1:${s.address().port}${p}`, { method })).headers.get('cache-control');
    assert.equal(await cache('/stream/bot/overlay/alerts/KEY'), 'no-transform');
    assert.equal(await cache('/dashboard?cache=no-store'), 'no-store, no-transform');
    assert.equal(await cache('/vault/in/KEY?status=404'), 'no-transform', 'a page that says no is a page too');
    assert.equal(await cache('/dashboard?cache=no-store,%20no-transform'), 'no-store, no-transform', 'said once');
    assert.equal(await cache('/dashboard', 'HEAD'), 'no-transform');
    assert.equal(await cache('/raw'), 'private, no-transform');
    assert.equal(await cache('/docs?cache=public'), 'public', 'a public page is counted');
    assert.equal(await cache('/data'), 'no-store'); assert.equal(await cache('/file.css'), 'public, max-age=60');
    s.close();
});

test('the site uses it, and the privacy page and the data list no longer say there is no third-party counter', () => {
    const server = read('dashboard/server.js');
    assert.match(server, /scriptSrc: \[[^\]]*counterSource\]/);
    assert.ok(server.indexOf('app.use(counterHeaders)') > server.indexOf('app.use(helmet('), 'after helmet');
    const privacy = read('dashboard/views/privacy-tailwind.ejs');
    assert.doesNotMatch(privacy, /no third-party analytics/); assert.match(privacy, /id="visitor-counter"/); assert.match(privacy, /never on the dashboard/);
    assert.match(read('dashboard/content/legal/data-inventory.js'), /Visits to our public pages/);
});
