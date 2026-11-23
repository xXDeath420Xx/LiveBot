import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import ejs from 'ejs';

/*
 * Studio Web's page (dashboard/routes/studio-web.js, dashboard/views/studio-web.ejs), without a database:
 *   - signed out: the Discord sign-in, then back to /studio/web (?dock=1 kept); no other new route exists
 *   - signed in: the page renders (also the OBS dock layout), with its page data and no OBS password or token in it
 *   - its CSP allows obs-websocket on 127.0.0.1 only, and has no upgrade-insecure-requests (that would make ws:// wss://)
 *   - the page uses the existing session + CSRF device endpoints, never a new one; the links to it exist
 * Assertions on rendered pages are booleans (a failing assert.match on a whole page makes node's diff spin).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const { default: router, studioWebCsp, storageKeyFor, needStudioWebPage } = await import('../dashboard/routes/studio-web.js');

const SITE_CSP = "default-src 'self';script-src 'self' 'unsafe-inline';connect-src 'self' https://api.twitch.tv blob:;object-src 'none';upgrade-insecure-requests;report-uri /csp-report";

function app(user) {
    const a = express();
    a.set('view engine', 'ejs');
    a.set('views', path.join(root, 'dashboard/views'));
    a.use((req, res, next) => {
        req.isAuthenticated = () => !!user;
        req.user = user;
        res.setHeader('Content-Security-Policy', SITE_CSP);
        res.locals.csrfToken = 'test-csrf';
        next();
    });
    a.use('/', router);
    return a;
}
function get(a, url) {
    return new Promise((resolve, reject) => {
        const srv = a.listen(0, '127.0.0.1', () => {
            http.get(`http://127.0.0.1:${srv.address().port}${url}`, (res) => {
                let body = '';
                res.on('data', (c) => { body += c; });
                res.on('end', () => { srv.close(); resolve({ status: res.statusCode, headers: res.headers, body }); });
            }).on('error', (e) => { srv.close(); reject(e); });
        });
    });
}

test('signed out: /studio/web sends you to the Discord sign-in and back (also for the OBS dock)', async () => {
    const r = await get(app(null), '/studio/web');
    assert.equal(r.status, 302);
    assert.equal(r.headers.location, '/auth/discord?returnTo=%2Fstudio%2Fweb');
    const d = await get(app(null), '/studio/web?dock=1');
    assert.equal(d.headers.location, '/auth/discord?returnTo=%2Fstudio%2Fweb%3Fdock%3D1');
    // the gate itself: no session, no next()
    let nexted = false;
    needStudioWebPage({ isAuthenticated: () => false, query: {} }, { redirect: () => {} }, () => { nexted = true; });
    assert.equal(nexted, false);
    needStudioWebPage({ isAuthenticated: () => true, user: { id: '1' }, query: {} }, {}, () => { nexted = true; });
    assert.equal(nexted, true);
});

test('the router has only GET pages (Studio Web and the hub pages, tests/studio-web-hub-pages.test.js): no new device or token endpoint', () => {
    const routes = router.stack.filter((l) => l.route).map((l) => `${Object.keys(l.route.methods).join(',')} ${l.route.path}`);
    assert.deepEqual(routes, ['get /studio/web', 'get /studio/web/live', 'get /studio/web/alerts', 'get /studio/web/layout', 'get /studio/web/filters', 'get /studio/web/giveaways', 'get /studio/web/stats', 'get /studio/web/labels', 'get /studio/web/tips', 'get /studio/web/panels']);
    const js = read('dashboard/public/js/studio-web/app.js');
    const posts = [...js.matchAll(/fetch\(\s*[`'"]([^`'"]+)/g)].map((m) => m[1]);
    assert.deepEqual(posts.sort(), ['/stream/bot/api/devices/${encodeURIComponent(d.deviceId)}/revoke', '/stream/bot/api/devices/token'].sort(), 'only the existing session + CSRF endpoints');
    const sb = read('dashboard/routes/stream-bot.js');
    assert.ok(/router\.post\('\/stream\/bot\/api\/devices\/token', needApi/.test(sb), 'the token endpoint needs a session');
    assert.ok(/router\.post\('\/stream\/bot\/api\/devices\/:id\/revoke', needApi/.test(sb));
    assert.ok(!/csrfExempt[^\n]*devices\/token/.test(read('dashboard/server.js')), 'and is not CSRF-exempt');
});

test('signed in: the page renders, Dark by default, with page data and nothing secret; the dock layout has no site chrome', async () => {
    const user = { id: '123456789012345678', username: 'maplefan' };
    const r = await get(app(user), '/studio/web');
    assert.equal(r.status, 200, r.body.slice(0, 300));
    const b = r.body;
    assert.equal(b.includes('<title>Studio Web · CertiFried</title>'), true);
    assert.equal(b.includes('data-theme="dark"'), true);
    assert.equal(b.includes('id="sw-obs-form"'), true);
    assert.equal(b.includes('id="sw-hr-pick"'), true);
    assert.equal(b.includes('What needs the desktop app'), true);
    assert.equal(b.includes('src="/js/studio-web/app.js"'), true);
    assert.equal(b.includes('value="127.0.0.1"'), true, '127.0.0.1 by default');
    assert.equal(/localhost/i.test(b), false, 'never "localhost"');
    assert.equal(/sbd_[A-Za-z0-9_-]{20,}/.test(b), false, 'no device token in the page');
    const data = JSON.parse(b.match(/<script type="application\/json" id="sw-data">([^<]*)<\/script>/)[1]);
    assert.deepEqual(Object.keys(data).sort(), ['dock', 'dockUrl', 'site', 'userKey', 'version', 'wsUrl']);
    assert.equal(data.userKey, storageKeyFor(user.id));
    assert.notEqual(data.userKey, user.id, 'the Discord id is not used as the storage key');
    assert.equal(/^wss:\/\//.test(data.wsUrl), true);
    assert.equal(r.headers['cache-control'], 'no-store');

    const d = await get(app(user), '/studio/web?dock=1');
    assert.equal(d.status, 200);
    assert.equal(d.body.includes('sw-dock'), true);
    assert.equal(d.body.includes('Use it inside OBS'), false);
});

test('CSP: obs-websocket on loopback only, no upgrade-insecure-requests, the rest of the site policy kept', async () => {
    const csp = studioWebCsp(SITE_CSP, 'wss://certifriedmultitool.com/stream/bot/ws');
    assert.equal(/upgrade-insecure-requests/.test(csp), false);
    const connect = csp.split(';').find((p) => p.startsWith('connect-src')).split(/\s+/);
    for (const src of ["'self'", 'https://api.twitch.tv', 'ws://127.0.0.1:*', 'wss://certifriedmultitool.com']) assert.ok(connect.includes(src), src);
    assert.equal(connect.some((s) => s === 'ws:' || s === '*' || /localhost|\[/.test(s)), false, 'no other ws:// hosts (and no IPv6 literal: CSP refuses it)');
    for (const keep of ["default-src 'self'", "object-src 'none'", 'report-uri /csp-report']) assert.ok(csp.includes(keep), keep);
    assert.equal(studioWebCsp(csp), csp.replace(/;$/, ''), 'applying it twice adds nothing');
    const r = await get(app({ id: '1' }), '/studio/web');
    assert.equal(r.headers['content-security-policy'].includes('ws://127.0.0.1:*'), true);
    assert.equal(r.headers['content-security-policy'].includes('upgrade-insecure-requests'), false);
});

test('reachable: mounted in server.js, linked from Devices, the download page and the Studio pages nav', () => {
    assert.ok(read('dashboard/server.js').includes("import('./routes/studio-web.js')"));
    assert.ok(read('dashboard/views/stream-bot/devices.ejs').includes('href="/studio/web"'));
    const dl = read('dashboard/views/studio-download.ejs');
    assert.ok(dl.includes('No install? Use Studio Web') && dl.includes('href="/studio/web"'));
    assert.ok(read('dashboard/views/partials/studio-nav.ejs').includes("'/studio/web'"));
    const page = read('dashboard/views/studio-web.ejs');
    ejs.compile(page, { filename: path.join(root, 'dashboard/views/studio-web.ejs') });
});

test('the OBS password and device key stay in the browser: app.js never sends them to CertiFried', () => {
    const js = read('dashboard/public/js/studio-web/app.js');
    // the only places the password is read: the OBS form and saving it locally when "Remember" is on
    assert.equal(/password[^\n]*fetch\(|fetch\([^\n]*password/i.test(js), false);
    assert.equal(/engine\.(request|sendState|sendEvent)\([^)]*password/i.test(js), false);
    const engine = read('dashboard/public/js/studio-web/engine.js');
    assert.ok(engine.includes("client: { app: WEB_APP, version }"));
    assert.ok(read('dashboard/public/js/studio-web/obs-client.js').includes("LOOPBACK = Object.freeze(['127.0.0.1'])"));
});
