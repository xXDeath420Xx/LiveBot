'use strict';
/*
 * Task 2.3: the Studio page served to the app's browser dock (src/engine/renderer-server.js), window.studio over a
 * WebSocket (src/renderer/studio-shim.js), and the electron shim's file:// -> /sounds/ mapping for the bridge's player.
 *
 * Local security (spec 10.5): 127.0.0.1 only; /auth?t=<per-launch token> gives a random session in cookie cf_t_<port>,
 * needed by every other request; Host must be 127.0.0.1:<port>; any Origin must be http://127.0.0.1:<port>; the token
 * (and the session values) never appear in any log.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const WebSocket = require('ws');
const { createRendererServer, readAllowlists } = require('../src/engine/renderer-server');
const { createElectronShim } = require('../src/engine/electron-shim');

const RENDERER = path.join(__dirname, '..', 'src', 'renderer');
const ASSETS = path.join(__dirname, '..', 'assets');
const PRELOAD = path.join(__dirname, '..', 'src', 'preload', 'preload.js');
const SHIM = path.join(RENDERER, 'studio-shim.js');
const TOKEN = `tk-${'Q7x'.repeat(14)}`;
const tick = () => new Promise((r) => setImmediate(r));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// Everything any logger says during this file, and console output too: the token must never be in it.
const logged = [];
const sessionsSeen = new Set();
const logger = { info: (m) => logged.push(String(m)), warn: (m) => logged.push(String(m)), error: (m) => logged.push(String(m)) };
for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    const orig = console[k];
    console[k] = (...a) => { logged.push(a.map(String).join(' ')); if (k === 'error') orig.apply(console, a); };
}

function fakeRegistry() {
    const pushFns = new Set();
    const calls = [];
    return {
        calls,
        list: () => ['state:get', 'app:copy'],
        async invoke(channel, payload) {
            calls.push({ channel, payload });
            if (channel === 'state:get') return { ok: true, state: { host: 'app', version: '0.2.31', n: payload?.n ?? null }, pendingCode: null };
            if (channel === 'app:copy') throw new Error('handler blew up');
            if (channel === 'obs:save') return { ok: false, error: 'OBS is not running', code: 'obs_down' };
            throw Object.assign(new Error(`nothing handles ${channel}`), { code: 'unknown_channel' });
        },
        onPush(fn) { pushFns.add(fn); return () => pushFns.delete(fn); },
        push(channel, data) { for (const fn of [...pushFns]) fn(channel, data); },
        subscribers: () => pushFns.size,
    };
}

function soundFolders() {
    const ud = tmp('cfs-rs-ud-');
    const local = path.join(ud, 'Sounds');
    const dash = path.join(ud, 'Dashboard sounds');
    fs.mkdirSync(local); fs.mkdirSync(dash);
    fs.writeFileSync(path.join(local, 'air horn.mp3'), 'LOCAL-AIRHORN');
    fs.writeFileSync(path.join(local, '12.mp3'), 'LOCAL-12');
    fs.writeFileSync(path.join(dash, '12.mp3'), 'DASH-12');
    fs.writeFileSync(path.join(dash, 'k9Z.ogg'), 'DASH-K9Z');
    fs.writeFileSync(path.join(dash, 'index.json'), '[]');
    fs.writeFileSync(path.join(ud, 'secret.mp3'), 'SECRET');
    return { ud, local, dash };
}

/** /auth?t=<token> -> the session cookie ("cf_t_<port>=<value>"). */
async function login(port) {
    const r = await get(port, `/auth?t=${TOKEN}`, { Host: `127.0.0.1:${port}` });
    assert.equal(r.status, 302);
    const cookie = r.headers['set-cookie'][0].split(';')[0];
    sessionsSeen.add(cookie.split('=')[1]);
    return cookie;
}

async function start(opts = {}) {
    const registry = opts.registry || fakeRegistry();
    const folders = soundFolders();
    const server = await createRendererServer({ token: TOKEN, port: opts.port || 0, rendererDir: RENDERER, assetsDir: ASSETS, soundDirs: [folders.local, folders.dash], registry, logger, ...opts.extra });
    const host = `127.0.0.1:${server.port}`;
    const cookie = await login(server.port);
    return { server, registry, folders, host, cookie, origin: `http://${host}`, good: { Host: host, Cookie: cookie }, wsHeaders: { Origin: `http://${host}`, Cookie: cookie } };
}

function get(port, p, headers = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: p, method, headers, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        req.end();
    });
}

function openWs(port, headers = {}, p = '/ws') {
    return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`, { headers });
        const msgs = [];
        ws.on('message', (d) => msgs.push(JSON.parse(String(d))));
        ws.on('open', () => resolve({ ok: true, ws, msgs }));
        ws.on('unexpected-response', (_req, res) => { resolve({ ok: false, status: res.statusCode }); ws.terminate?.(); });
        ws.on('error', (e) => resolve({ ok: false, error: e.message }));
    });
}
const waitFor = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); } return null; };

// ── the server: auth, Host, Origin, static files ──────────────────────────────────────────────

test('createRendererServer listens on 127.0.0.1 only and refuses a missing or short token', async () => {
    const s = await start();
    try {
        assert.ok(Number.isInteger(s.server.port) && s.server.port > 0);
        assert.equal(s.server.address().address, '127.0.0.1');
    } finally { await s.server.close(); }
    for (const token of [undefined, '', 'short', 42, `${'a'.repeat(15)}!`, 'a b'.repeat(8), 'x'.repeat(257), `${'a'.repeat(16)}\n`]) {
        await assert.rejects(createRendererServer({ token, port: 0, rendererDir: RENDERER, soundDirs: [], registry: fakeRegistry(), logger }), (e) => e.code === 'bad_token', JSON.stringify(token));
    }
    for (const token of ['a'.repeat(16), 'Az09_-'.repeat(40).slice(0, 256)]) {
        const srv = await createRendererServer({ token, port: 0, rendererDir: RENDERER, soundDirs: [], registry: fakeRegistry(), logger });
        await srv.close();
    }
});

test('GET /auth?t=<token> sets a random session (never the token) in cf_t_<port> (HttpOnly, SameSite=Strict, Path=/), 302 /index.html', async () => {
    const s = await start();
    try {
        const p = s.server.port;
        const r = await get(p, `/auth?t=${TOKEN}`, { Host: s.host });
        assert.equal(r.status, 302);
        assert.equal(r.headers.location, '/index.html');
        assert.equal(r.headers['set-cookie'].length, 1);
        const m = r.headers['set-cookie'][0].match(new RegExp(`^cf_t_${p}=([0-9a-f]{64}); HttpOnly; SameSite=Strict; Path=/$`));
        assert.ok(m, r.headers['set-cookie'][0].replace(TOKEN, '<token>'));
        assert.ok(!r.headers['set-cookie'][0].includes(TOKEN), 'the token is never the cookie');
        const cookie = `cf_t_${p}=${m[1]}`;
        sessionsSeen.add(m[1]);
        assert.notEqual(cookie, s.cookie, 'each /auth gives a new session');

        const page = await get(p, '/index.html', { Host: s.host, Cookie: cookie });
        assert.equal(page.status, 200);
        assert.match(page.headers['content-type'], /^text\/html/);
        assert.match(page.body, /<title>CertiFried Studio<\/title>/);
        assert.equal((await get(p, '/index.html', s.good)).status, 200, 'the earlier session still works');
        // without a current session, nothing is served
        for (const c of [undefined, `cf_t_${p}=${TOKEN}`, `cf_t=${TOKEN}`, `cf_t=${m[1]}`, `cf_t_${p + 1}=${m[1]}`, `cf_t_${p}=${m[1]}0`, `cf_t_${p}=${'0'.repeat(64)}`, 'other=1']) {
            assert.equal((await get(p, '/app.js', c ? { Host: s.host, Cookie: c } : { Host: s.host })).status, 403, String(c).replace(TOKEN, '<token>'));
        }
        // other cookies next to it are fine
        assert.equal((await get(p, '/app.js', { Host: s.host, Cookie: `a=1; ${cookie}; b=2` })).status, 200);
        // /session tells the shim whether its session is still known
        assert.equal((await get(p, '/session', s.good)).status, 204);
        assert.equal((await get(p, '/session', { Host: s.host })).status, 403);
    } finally { await s.server.close(); }
});

test('sessions: only the 16 newest are kept, and a restarted server (same port) knows none of the old ones', async () => {
    const s = await start();
    const p = s.server.port;
    const cookies = [s.cookie];
    for (let i = 0; i < 16; i++) cookies.push(await login(p));
    try {
        assert.equal((await get(p, '/session', { Host: s.host, Cookie: cookies[0] })).status, 403, 'the oldest was dropped');
        for (const c of cookies.slice(1)) assert.equal((await get(p, '/session', { Host: s.host, Cookie: c })).status, 204);
    } finally { await s.server.close(); }
    const again = await start({ port: p });
    try {
        assert.equal(again.server.port, p);
        for (const c of cookies) assert.equal((await get(p, '/index.html', { Host: again.host, Cookie: c })).status, 403);
        assert.equal((await get(p, '/index.html', again.good)).status, 200);
    } finally { await again.server.close(); }
});

test('a wrong or missing token at /auth is 403 and sets no cookie', async () => {
    const s = await start();
    try {
        for (const q of [`/auth?t=${TOKEN}0`, `/auth?t=${TOKEN.slice(0, -1)}`, '/auth?t=', '/auth', `/auth?token=${TOKEN}`]) {
            const r = await get(s.server.port, q, { Host: s.host });
            assert.equal(r.status, 403, q);
            assert.equal(r.headers['set-cookie'], undefined, q);
        }
    } finally { await s.server.close(); }
});

test('a wrong Host is 403 everywhere (localhost:<port>, evil.test, another port), /auth included', async () => {
    const s = await start();
    try {
        for (const host of [`localhost:${s.server.port}`, 'evil.test', `127.0.0.1:${s.server.port + 1}`, '127.0.0.1', `[::1]:${s.server.port}`]) {
            assert.equal((await get(s.server.port, '/index.html', { ...s.good, Host: host })).status, 403, host);
            assert.equal((await get(s.server.port, '/session', { ...s.good, Host: host })).status, 403, host);
            const a = await get(s.server.port, `/auth?t=${TOKEN}`, { Host: host });
            assert.equal(a.status, 403, `/auth with Host ${host}`);
            assert.equal(a.headers['set-cookie'], undefined);
        }
    } finally { await s.server.close(); }
});

test('an Origin other than http://127.0.0.1:<port> is 403; the right one, or none, is served', async () => {
    const s = await start();
    try {
        for (const origin of ['http://evil.test', `http://localhost:${s.server.port}`, 'null', `https://127.0.0.1:${s.server.port}`, `http://127.0.0.1:${s.server.port + 1}`]) {
            assert.equal((await get(s.server.port, '/index.html', { ...s.good, Origin: origin })).status, 403, origin);
            assert.equal((await get(s.server.port, `/auth?t=${TOKEN}`, { Host: s.host, Origin: origin })).status, 403, `/auth ${origin}`);
        }
        assert.equal((await get(s.server.port, '/index.html', { ...s.good, Origin: s.origin })).status, 200);
        assert.equal((await get(s.server.port, '/index.html', s.good)).status, 200);
    } finally { await s.server.close(); }
});

test('static files come from src/renderer only: traversal is 403, unknown files 404, HEAD works, other methods 405', async () => {
    const s = await start();
    try {
        for (const p of ['/..%2Fmain%2Fmain.js', '/..%2f..%2fpackage.json', '/%2e%2e%2fmain%2fmain.js', '/..%5Cmain%5Cmain.js', '/x%00.js']) {
            const r = await get(s.server.port, p, s.good);
            assert.equal(r.status, 403, p);
            assert.ok(!r.body.includes('require('), `${p} served no source`);
        }
        assert.equal((await get(s.server.port, '/main/main.js', s.good)).status, 404);
        assert.equal((await get(s.server.port, '/nope.js', s.good)).status, 404);
        const js = await get(s.server.port, '/app.js', s.good);
        assert.equal(js.status, 200);
        assert.match(js.headers['content-type'], /^text\/javascript/);
        assert.equal(js.headers['x-content-type-options'], 'nosniff');
        assert.equal(js.headers['cross-origin-resource-policy'], 'same-origin');
        assert.equal(js.body, fs.readFileSync(path.join(RENDERER, 'app.js'), 'utf8'));
        assert.match((await get(s.server.port, '/styles.css', s.good)).headers['content-type'], /^text\/css/);
        const head = await get(s.server.port, '/app.js', s.good, 'HEAD');
        assert.equal(head.status, 200);
        assert.equal(head.body, '');
        assert.equal((await get(s.server.port, '/app.js', s.good, 'POST')).status, 405);
        assert.equal((await get(s.server.port, '/', s.good)).status, 200, '/ is the page');
        // ':' (NTFS alternate data streams: index.html::$DATA would skip the rewrite) is refused anywhere in the path
        for (const p of ['/index.html::$DATA', '/index.html%3A%3A%24DATA', '/app.js:x', '/a:b/app.js']) assert.equal((await get(s.server.port, p, s.good)).status, 403, p);
    } finally { await s.server.close(); }
});

test('every HTML response says frame-ancestors none and X-Frame-Options DENY; other files do not need it', async () => {
    const s = await start();
    try {
        for (const p of ['/', '/index.html', '/audio.html', '/prompt.html']) {
            const r = await get(s.server.port, p, s.good);
            assert.equal(r.status, 200, p);
            assert.equal(r.headers['content-security-policy'], "frame-ancestors 'none'", p);
            assert.equal(r.headers['x-frame-options'], 'DENY', p);
        }
        const js = await get(s.server.port, '/app.js', s.good);
        assert.equal(js.headers['x-frame-options'], undefined);
    } finally { await s.server.close(); }
});

test('the brand icon and the two fonts the unchanged page asks for (../../assets/...) are served; nothing else from assets', async () => {
    const s = await start();
    try {
        const icon = await get(s.server.port, '/assets/icon.png', s.good);
        assert.equal(icon.status, 200);
        assert.equal(icon.headers['content-type'], 'image/png');
        for (const f of ['Geist-Variable.woff2', 'GeistMono-Variable.woff2']) {
            const r = await get(s.server.port, `/assets/fonts/${f}`, s.good);
            assert.equal(r.status, 200, f);
            assert.equal(r.headers['content-type'], 'font/woff2');
        }
        for (const p of ['/assets/tray.png', '/assets/fonts/OFL-Geist.txt', '/assets/obs-theme', '/assets/..%2Fpackage.json', '/assets/fonts/..%2Ficon.png']) {
            assert.ok([403, 404].includes((await get(s.server.port, p, s.good)).status), p);
        }
        assert.equal((await get(s.server.port, '/assets/icon.png', { Host: s.host })).status, 403, 'the cookie is needed here too');
    } finally { await s.server.close(); }
});

test('index.html: the CSP gains connect-src ws://127.0.0.1:<port> and media-src, and the shim loads before the first app script', async () => {
    const s = await start();
    try {
        const { body } = await get(s.server.port, '/index.html', s.good);
        const csp = body.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/)[1];
        assert.match(csp, new RegExp(`connect-src ws://127\\.0\\.0\\.1:${s.server.port} 'self'(;|$)`));
        assert.match(csp, /media-src 'self'/);
        assert.match(csp, /script-src 'self'/);
        assert.match(csp, /default-src 'none'/);
        assert.match(csp, /img-src 'self' data:/);
        assert.equal(body.split('<script src="/studio-shim.js"></script>').length, 2, 'injected exactly once');
        assert.ok(body.indexOf('<script src="/studio-shim.js"></script>') < body.indexOf('<script src="update-text.js"></script>'));
        assert.equal(body.indexOf('<script'), body.indexOf('<script src="/studio-shim.js"></script>'), 'before every other script');
        // the rest of the page is unchanged
        const original = fs.readFileSync(path.join(RENDERER, 'index.html'), 'utf8');
        const strip = (h) => h.replace(/<meta http-equiv="Content-Security-Policy" content="[^"]*">/, '').replace('<script src="/studio-shim.js"></script>\n', '');
        assert.equal(strip(body), strip(original));
        // / and every letter case of index.html are the same page (Windows file names ignore case)
        for (const p of ['/', '/INDEX.HTML', '/Index.Html']) assert.equal((await get(s.server.port, p, s.good)).body, body, p);
        const shim = await get(s.server.port, '/studio-shim.js', s.good);
        assert.equal(shim.status, 200);
        assert.match(shim.headers['content-type'], /^text\/javascript/);
    } finally { await s.server.close(); }
});

test('GET /sounds/<name>: Sounds then Dashboard sounds; ?from=dashboard picks the dashboard file; audio files only; no traversal', async () => {
    const s = await start();
    try {
        const p = s.server.port;
        let r = await get(p, '/sounds/air%20horn.mp3', s.good);
        assert.equal(r.status, 200);
        assert.equal(r.body, 'LOCAL-AIRHORN');
        assert.equal(r.headers['content-type'], 'audio/mpeg');
        assert.equal(r.headers['content-length'], String('LOCAL-AIRHORN'.length));
        assert.equal((await get(p, '/sounds/12.mp3', s.good)).body, 'LOCAL-12', 'Sounds first');
        assert.equal((await get(p, '/sounds/12.mp3?from=dashboard', s.good)).body, 'DASH-12');
        r = await get(p, '/sounds/k9Z.ogg', s.good);
        assert.equal(r.body, 'DASH-K9Z', 'then Dashboard sounds');
        assert.equal(r.headers['content-type'], 'audio/ogg');
        assert.equal((await get(p, '/sounds/air%20horn.mp3?from=dashboard', s.good)).status, 404, 'from=dashboard looks only there');
        for (const bad of ['/sounds/index.json', '/sounds/missing.mp3', '/sounds/', '/sounds/Sounds']) assert.equal((await get(p, bad, s.good)).status, 404, bad);
        for (const bad of ['/sounds/..%2Fsecret.mp3', '/sounds/..%5Csecret.mp3', '/sounds/%2e%2e%2fsecret.mp3', '/sounds/air%20horn.mp3%3Aads', '/sounds/a%00.mp3', '/sounds/sub/x.mp3']) {
            const b = await get(p, bad, s.good);
            assert.ok([403, 404].includes(b.status), `${bad} -> ${b.status}`);
            assert.ok(!b.body.includes('SECRET'), bad);
        }
        assert.equal((await get(p, '/sounds/air%20horn.mp3', { Host: s.host })).status, 403, 'the bridge sends a session cookie');
        assert.equal((await get(p, '/sounds/air%20horn.mp3', { Host: s.host, Cookie: `cf_t_${p}=${TOKEN}` })).status, 403, 'the token is not a session');
        assert.equal((await get(p, '/sounds/air%20horn.mp3', { ...s.good, Host: `localhost:${p}` })).status, 403);
    } finally { await s.server.close(); }
});

// ── the WebSocket ────────────────────────────────────────────────────────────────────────────

test('WS /ws needs the cookie, the right Host and an Origin of http://127.0.0.1:<port>', async () => {
    const s = await start();
    try {
        const p = s.server.port;
        for (const [label, headers, wsPath] of [
            ['no cookie', { Origin: s.origin }],
            ['wrong cookie', { Origin: s.origin, Cookie: `cf_t_${p}=nope` }],
            ['the token as cookie', { Origin: s.origin, Cookie: `cf_t_${p}=${TOKEN}` }],
            ['no Origin', { Cookie: s.cookie }],
            ['wrong Origin', { Origin: 'http://evil.test', Cookie: s.cookie }],
            ['localhost Origin', { Origin: `http://localhost:${p}`, Cookie: s.cookie }],
            ['wrong Host', { Host: `localhost:${p}`, Origin: s.origin, Cookie: s.cookie }],
            ['another path', { Origin: s.origin, Cookie: s.cookie }, '/other'],
        ]) {
            const r = await openWs(p, headers, wsPath);
            assert.equal(r.ok, false, label);
            assert.equal(r.status, 403, label);
        }
        const good = await openWs(p, s.wsHeaders);
        assert.equal(good.ok, true);
        good.ws.close();
    } finally { await s.server.close(); }
});

test('WS: {id, call:"state:get", payload} -> {id, result} where result is exactly what handle() returned', async () => {
    const s = await start();
    try {
        const c = await openWs(s.server.port, s.wsHeaders);
        c.ws.send(JSON.stringify({ id: 7, call: 'state:get', payload: { n: 3 } }));
        const m = await waitFor(() => c.msgs.find((x) => x.id === 7));
        assert.deepEqual(m, { id: 7, result: { ok: true, state: { host: 'app', version: '0.2.31', n: 3 }, pendingCode: null } });
        assert.deepEqual(s.registry.calls, [{ channel: 'state:get', payload: { n: 3 } }]);

        c.ws.send(JSON.stringify({ id: 'b', call: 'obs:save', payload: {} }));
        assert.deepEqual(await waitFor(() => c.msgs.find((x) => x.id === 'b')), { id: 'b', result: { ok: false, error: 'OBS is not running', code: 'obs_down' } });
        c.ws.close();
    } finally { await s.server.close(); }
});

test('WS: a channel outside preload.js CALLS, or with no handler, answers like preload\'s unknown call; a throwing handler is call_failed', async () => {
    const s = await start();
    try {
        const c = await openWs(s.server.port, s.wsHeaders);
        const unknown = { ok: false, error: 'unknown call', code: 'unknown_channel' };
        c.ws.send(JSON.stringify({ id: 1, call: 'prompt:get' }));     // a real ipcMain channel, but not the dock's
        c.ws.send(JSON.stringify({ id: 2, call: 'pair', payload: {} })); // allowlisted, nothing handles it here
        c.ws.send(JSON.stringify({ id: 3, call: 'app:copy', payload: { text: 'x' } }));
        c.ws.send('not json');
        c.ws.send(JSON.stringify({ id: 4 }));
        c.ws.send(JSON.stringify({ call: 'state:get' }));
        await waitFor(() => c.msgs.length >= 4);
        await new Promise((r) => setTimeout(r, 50));
        const byId = (id) => c.msgs.find((x) => x.id === id);
        assert.deepEqual(byId(1), { id: 1, result: unknown });
        assert.deepEqual(byId(2), { id: 2, result: unknown });
        assert.deepEqual(byId(3), { id: 3, result: { ok: false, error: 'Something went wrong in Studio', code: 'call_failed' } });
        assert.deepEqual(byId(4), { id: 4, result: { ok: false, error: 'bad message', code: 'bad_message' } });
        assert.equal(c.msgs.length, 4, 'messages without an id get no answer');
        assert.deepEqual(s.registry.calls.map((x) => x.channel), ['pair', 'app:copy'], 'prompt:get never reached the registry');
        assert.equal(c.ws.readyState, WebSocket.OPEN, 'bad messages do not close the socket');
        c.ws.close();
    } finally { await s.server.close(); }
});

test('WS: a push from main (dock webContents.send) reaches every client as {push, data}; broadcast() too; close() ends it all', async () => {
    const s = await start();
    const a = await openWs(s.server.port, s.wsHeaders);
    const b = await openWs(s.server.port, s.wsHeaders);
    s.registry.push('state', { paired: true });
    s.server.broadcast('activity', { title: 'hi' });
    assert.ok(await waitFor(() => a.msgs.length >= 2 && b.msgs.length >= 2));
    for (const c of [a, b]) assert.deepEqual(c.msgs, [{ push: 'state', data: { paired: true } }, { push: 'activity', data: { title: 'hi' } }]);
    assert.equal(s.registry.subscribers(), 1);
    const closed = new Promise((r) => a.ws.on('close', r));
    await s.server.close();
    await closed;
    assert.equal(s.registry.subscribers(), 0, 'close() unsubscribes from pushes');
    assert.equal((await get(s.server.port, '/index.html', s.good).catch((e) => ({ error: e.code }))).error, 'ECONNREFUSED');
});

test('WS: messages over 4 MiB close the socket (1009); a 3 MiB call is still answered', async () => {
    const s = await start();
    try {
        const c = await openWs(s.server.port, s.wsHeaders);
        c.ws.send(JSON.stringify({ id: 1, call: 'state:get', payload: { big: 'x'.repeat(3 * 1024 * 1024) } }));
        assert.ok(await waitFor(() => c.msgs.find((m) => m.id === 1), 5000), '3 MiB answered');
        const closed = new Promise((r) => c.ws.on('close', (code) => r(code)));
        c.ws.send(JSON.stringify({ id: 2, call: 'state:get', payload: { big: 'x'.repeat(4 * 1024 * 1024 + 10) } }));
        assert.equal(await closed, 1009);
        assert.equal(c.msgs.find((m) => m.id === 2), undefined);
    } finally { await s.server.close(); }
});

test('WS heartbeat: a client that stops answering pings is terminated; a live one stays', async () => {
    const s = await start({ extra: { heartbeatMs: 40 } });
    try {
        const live = await openWs(s.server.port, s.wsHeaders);
        const dead = await new Promise((resolve) => {
            const ws = new WebSocket(`ws://${s.host}/ws`, { headers: s.wsHeaders, autoPong: false });
            ws.on('open', () => resolve(ws));
        });
        const deadClosed = new Promise((r) => dead.on('close', () => r(true)));
        assert.equal(await Promise.race([deadClosed, new Promise((r) => setTimeout(() => r(false), 2000))]), true, 'the silent client was cut');
        await new Promise((r) => setTimeout(r, 200));
        assert.equal(live.ws.readyState, WebSocket.OPEN, 'the live client is still there');
        live.ws.send(JSON.stringify({ id: 1, call: 'state:get' }));
        assert.ok(await waitFor(() => live.msgs.find((m) => m.id === 1)));
        live.ws.close();
    } finally { await s.server.close(); }
});

test('broadcast: voice-level is skipped for a client with over 1 MiB unsent; state and activity are not', async () => {
    const s = await start();
    try {
        const c = await openWs(s.server.port, s.wsHeaders);
        c.ws._socket.pause();   // the page stops reading: the engine's send buffer fills
        const big = 'y'.repeat(4 * 1024 * 1024);
        for (let i = 0; i < 16; i++) s.server.broadcast('state', { i, big });
        await new Promise((r) => setTimeout(r, 100));
        s.server.broadcast('voice-level', { level: 0.9 });
        s.server.broadcast('activity', { title: 'after' });
        c.ws._socket.resume();
        assert.ok(await waitFor(() => c.msgs.some((m) => m.push === 'activity'), 20000), 'activity arrived');
        assert.equal(c.msgs.filter((m) => m.push === 'state').length, 16, 'every state arrived');
        assert.equal(c.msgs.filter((m) => m.push === 'voice-level').length, 0, 'the meter frame was skipped');
        // a client that keeps up gets voice-level
        s.server.broadcast('voice-level', { level: 0.1 });
        assert.ok(await waitFor(() => c.msgs.some((m) => m.push === 'voice-level')));
        c.ws.close();
    } finally { await s.server.close(); }
});

test('a server error after listen is logged without the token and never thrown', async () => {
    const s = await start();
    try {
        const before = logged.length;
        assert.doesNotThrow(() => s.server._http.emit('error', Object.assign(new Error(`boom ${TOKEN}`), { code: 'EBOOM' })));
        assert.ok(logged.slice(before).some((l) => /page server: error \(EBOOM\)/.test(l)));
        assert.equal((await get(s.server.port, '/session', s.good)).status, 204, 'still serving');
    } finally { await s.server.close(); }
});

// ── the allowlists ───────────────────────────────────────────────────────────────────────────

test('allowlist parity: studio-shim.js has exactly the CALLS and PUSHES sets of preload.js', () => {
    const pre = readAllowlists(fs.readFileSync(PRELOAD, 'utf8'));
    const shim = readAllowlists(fs.readFileSync(SHIM, 'utf8'));
    assert.ok(pre.calls.length > 100, `preload.js CALLS parsed (${pre.calls.length})`);
    assert.ok(pre.pushes.includes('state') && pre.pushes.includes('input-seen'));
    assert.deepEqual([...shim.calls].sort(), [...pre.calls].sort());
    assert.deepEqual([...shim.pushes].sort(), [...pre.pushes].sort());
    assert.equal(new Set(shim.calls).size, shim.calls.length, 'no duplicates');
});

// ── studio-shim.js in a fake page ────────────────────────────────────────────────────────────

/** Runs studio-shim.js against a fake window/document; WebSocket and setTimeout are the test's. */
function loadShim({ WebSocketImpl, setTimeoutImpl = setTimeout, port = 1234, fetchImpl = async () => ({ status: 204 }) } = {}) {
    const els = {
        'dot-engine': { className: 'dot ok', textContent: '' },
        'side-engine': { className: '', textContent: 'CertiFried: Connected' },
        'dot-obs': { className: 'dot ok', textContent: '' },
    };
    const documentElement = { dataset: {} };
    const document = { documentElement, getElementById: (id) => els[id] || null };
    const window = { location: { host: `127.0.0.1:${port}`, protocol: 'http:' } };
    const src = fs.readFileSync(SHIM, 'utf8');
    // eslint-disable-next-line no-new-func
    new Function('window', 'document', 'WebSocket', 'setTimeout', 'fetch', 'console', src)(window, document, WebSocketImpl, setTimeoutImpl, fetchImpl, { error() {}, warn() {}, log() {} });
    return { window, document, els, studio: window.studio };
}

/** A WebSocket the test drives by hand. */
function fakeSockets() {
    const all = [];
    class FakeWS {
        constructor(url) { this.url = url; this.sent = []; this.readyState = 0; all.push(this); }
        send(d) { if (this.readyState !== 1) throw new Error('not open'); this.sent.push(JSON.parse(d)); }
        close() { this.readyState = 3; }
        _open() { this.readyState = 1; this.onopen?.({}); }
        _msg(o) { this.onmessage?.({ data: JSON.stringify(o) }); }
        _close() { this.readyState = 3; this.onclose?.({}); }
    }
    FakeWS.OPEN = 1;
    return { FakeWS, all, last: () => all[all.length - 1] };
}

test('studio-shim: window.studio is fixed; calls wait for the socket; unknown calls and pushes behave like preload.js', async () => {
    const f = fakeSockets();
    const { studio, window } = loadShim({ WebSocketImpl: f.FakeWS, port: 4321 });
    assert.equal(f.last().url, 'ws://127.0.0.1:4321/ws');
    assert.equal(typeof studio.call, 'function');
    assert.equal(typeof studio.on, 'function');
    assert.throws(() => { 'use strict'; window.studio = {}; });
    assert.equal(window.studio, studio);

    // not allowlisted: preload's exact answer, nothing sent
    assert.deepEqual(await studio.call('prompt:get', {}), { ok: false, error: 'unknown call' });
    const off = studio.on('audio:play', () => {});
    assert.equal(typeof off, 'function');
    off();

    // queued until the socket opens
    const p = studio.call('state:get', { a: 1 });
    await tick();
    assert.deepEqual(f.last().sent, []);
    f.last()._open();
    assert.equal(f.last().sent.length, 1);
    const { id, call, payload } = f.last().sent[0];
    assert.equal(call, 'state:get');
    assert.deepEqual(payload, { a: 1 });
    f.last()._msg({ id, result: { ok: true, state: { x: 1 } } });
    assert.deepEqual(await p, { ok: true, state: { x: 1 } });

    // once open, calls go at once; ids differ
    const p2 = studio.call('obs:save', { port: 1 });
    const p3 = studio.call('obs:save', { port: 2 });
    const [m2, m3] = f.last().sent.slice(1);
    assert.notEqual(m2.id, m3.id);
    f.last()._msg({ id: m3.id, result: { ok: true, n: 3 } });
    f.last()._msg({ id: m2.id, result: { ok: false, error: 'e2' } });
    assert.deepEqual(await p2, { ok: false, error: 'e2' });
    assert.deepEqual(await p3, { ok: true, n: 3 });

    // pushes: only allowlisted channels, each listener gets data; unsubscribe works; one throwing listener does not stop others
    const got = [];
    const offState = studio.on('state', (d) => got.push(['a', d]));
    studio.on('state', () => { throw new Error('listener bug'); });
    studio.on('state', (d) => got.push(['c', d]));
    f.last()._msg({ push: 'state', data: { s: 1 } });
    f.last()._msg({ push: 'not-allowed', data: 1 });
    offState();
    f.last()._msg({ push: 'state', data: { s: 2 } });
    assert.deepEqual(got, [['a', { s: 1 }], ['c', { s: 1 }], ['c', { s: 2 }]]);
    // garbage from the socket is ignored
    f.last().onmessage({ data: 'not json' });
});

/** Fake timers: the shim's reconnects (<= 5 s) and its 30 s queue limits, run by hand. */
function fakeTimers() {
    const list = [];
    return {
        setTimeout: (fn, ms) => { list.push({ fn, ms }); return list.length; },
        nextReconnect() { const i = list.findIndex((t) => t.ms <= 5000); assert.ok(i >= 0, 'a reconnect is scheduled'); return list.splice(i, 1)[0]; },
        reconnects: () => list.filter((t) => t.ms <= 5000).length,
        runQueueLimits() { for (const t of list.filter((x) => x.ms === 30000)) { list.splice(list.indexOf(t), 1); t.fn(); } },
    };
}
const DISCONNECTED = { ok: false, error: 'disconnected', code: 'disconnected' };
const settled = async () => { for (let i = 0; i < 5; i++) await tick(); };

test('studio-shim: shows the connecting state, reconnects after 0.5, 1, 2, then 5 s, and refreshes state after a reconnect', async () => {
    const f = fakeSockets();
    const timers = fakeTimers();
    const { studio, els, document } = loadShim({ WebSocketImpl: f.FakeWS, setTimeoutImpl: timers.setTimeout });
    // connecting until the first open
    assert.equal(els['dot-engine'].className, 'dot warn');
    assert.equal(els['side-engine'].textContent, 'Studio: connecting…');
    assert.equal(document.documentElement.dataset.studioLink, 'connecting');

    const states = [];
    studio.on('state', (s) => states.push(s));
    const first = studio.call('state:get');
    f.last()._open();
    assert.equal(document.documentElement.dataset.studioLink, 'connected');
    f.last()._msg({ id: f.last().sent[0].id, result: { ok: true, state: { v: 1 } } });
    await first;
    assert.deepEqual(states, [], 'the first connection does not fake a state push (app.js asks for it)');

    // a call in flight when the socket drops resolves 'disconnected' at once (never hangs, never sent twice)
    const inflight = studio.call('obs:save', {});
    f.last()._close();
    assert.deepEqual(await inflight, DISCONNECTED);
    assert.equal(els['dot-engine'].className, 'dot warn');
    assert.equal(els['side-engine'].textContent, 'Studio: connecting…');
    assert.equal(document.documentElement.dataset.studioLink, 'connecting');

    // backoff 500, 1000, 2000, 5000, 5000 while it keeps failing (the engine is not up: /session cannot be reached)
    const delays = [];
    for (let i = 0; i < 5; i++) {
        await settled();
        const t = timers.nextReconnect();
        delays.push(t.ms);
        t.fn();             // a new socket
        f.last()._close();  // that fails too
    }
    assert.deepEqual(delays, [500, 1000, 2000, 5000, 5000]);

    // it comes back: queued calls go out, state is fetched again and handed to the 'state' listeners
    const queued = studio.call('obs:save', { q: 1 });
    await settled();
    timers.nextReconnect().fn();
    f.last()._open();
    const sent = f.last().sent;
    assert.deepEqual(sent.map((m) => m.call).sort(), ['obs:save', 'state:get']);
    for (const m of sent) f.last()._msg({ id: m.id, result: m.call === 'state:get' ? { ok: true, state: { v: 2 }, pendingCode: null } : { ok: true } });
    assert.deepEqual(await queued, { ok: true });
    await tick();
    assert.deepEqual(states, [{ v: 2 }]);
    timers.runQueueLimits();   // the queued call's 30 s limit fires after it went out: nothing happens

    // after a good connection the backoff starts again at 0.5 s
    f.last()._close();
    assert.equal(timers.nextReconnect().ms, 500);
});

test('studio-shim: queued calls answer "disconnected" after 30 s without a connection; at most 100 wait', async () => {
    const f = fakeSockets();
    const timers = fakeTimers();
    const { studio } = loadShim({ WebSocketImpl: f.FakeWS, setTimeoutImpl: timers.setTimeout });
    const waiting = [];
    for (let i = 0; i < 100; i++) waiting.push(studio.call('obs:save', { i }));
    let extraDone = null;
    studio.call('obs:save', { i: 100 }).then((r) => { extraDone = r; });
    await settled();
    assert.deepEqual(extraDone, DISCONNECTED, 'the 101st is answered at once');
    let done = 0;
    for (const w of waiting) w.then(() => { done++; });
    await settled();
    assert.equal(done, 0, 'the first 100 still wait');
    timers.runQueueLimits();   // 30 s pass with no connection
    for (const w of waiting) assert.deepEqual(await w, DISCONNECTED);
    // they are gone: an open now sends nothing of theirs
    f.last()._open();
    assert.deepEqual(f.last().sent, []);
});

test('studio-shim: after 3 refusals in a row (/session 403) it stops, answers waiting calls and says "Studio restarted — reopening…"', async () => {
    const f = fakeSockets();
    const timers = fakeTimers();
    const probes = [];
    let answer = 403;
    const fetchImpl = async (url, opts) => { probes.push({ url, opts }); if (answer === 'down') throw new TypeError('Failed to fetch'); return { status: answer }; };
    const { studio, els } = loadShim({ WebSocketImpl: f.FakeWS, setTimeoutImpl: timers.setTimeout, fetchImpl, port: 4444 });
    f.last()._open();
    f.last()._close();          // it had opened: no probe, just a reconnect
    await settled();
    assert.equal(probes.length, 0);

    const pending = studio.call('obs:save', {});
    // refusal, then the engine is unreachable (resets the count), then refusal, refusal, refusal -> stop
    const plan = [403, 'down', 401, 403, 403];
    for (let i = 0; i < plan.length; i++) {
        answer = plan[i];
        timers.nextReconnect().fn();
        f.last()._close();      // the upgrade failed
        await settled();
    }
    assert.equal(probes.length, 5);
    assert.equal(probes[0].url, 'http://127.0.0.1:4444/session');
    assert.equal(probes[0].opts.credentials, 'same-origin');
    assert.equal(timers.reconnects(), 0, 'no more retries');
    assert.deepEqual(await pending, DISCONNECTED);
    assert.equal(els['dot-engine'].className, 'dot warn');
    assert.equal(els['side-engine'].textContent, 'Studio restarted — reopening…');
    assert.deepEqual(await studio.call('state:get'), DISCONNECTED, 'later calls answer at once');
    const sockets = f.all.length;
    await settled();
    assert.equal(f.all.length, sockets, 'no new socket');
});

test('studio-shim against the real server: call round trip, pushes, and a reconnect after the socket is cut', async () => {
    const s = await start();
    try {
        // the browser sends the cookie and Origin by itself; here a ws client adds them
        class BrowserWS extends WebSocket {
            constructor(url) { super(url, { headers: s.wsHeaders }); }
        }
        const { studio } = loadShim({ WebSocketImpl: BrowserWS, port: s.server.port });
        assert.deepEqual(await studio.call('state:get', { n: 1 }), { ok: true, state: { host: 'app', version: '0.2.31', n: 1 }, pendingCode: null });
        const got = [];
        studio.on('voice-level', (d) => got.push(d));
        await waitFor(() => s.registry.subscribers() === 1);
        s.registry.push('voice-level', { level: 0.5 });
        assert.ok(await waitFor(() => got.length === 1));
        assert.deepEqual(got, [{ level: 0.5 }]);

        // cut every socket from the server side: the shim reconnects within ~0.5 s and fetches state for the page
        const states = [];
        studio.on('state', (x) => states.push(x));
        s.server.dropClients();
        assert.ok(await waitFor(() => states.length === 1, 4000), 'reconnected and refreshed state');
        assert.deepEqual(states[0], { host: 'app', version: '0.2.31', n: null });
        assert.deepEqual(await studio.call('state:get', { n: 2 }), { ok: true, state: { host: 'app', version: '0.2.31', n: 2 }, pendingCode: null });
        studio.call('app:quit');   // leave nothing pending
    } finally { await s.server.close(); }
});

// ── the electron shim: the audio window's file:// sounds -> /sounds/ ──────────────────────────

test('electron shim: audio:play file:// URLs under Sounds / Dashboard sounds become http://127.0.0.1:<port>/sounds/<name>; others stay', async () => {
    const folders = soundFolders();
    const requests = [];
    const notes = [];
    const link = {
        request(method, params) { requests.push({ method, params }); return Promise.resolve({}); },
        notify(event, data) { notes.push({ event, data }); },
        onEvent() {}, onPcm() {}, flush: () => Promise.resolve(),
    };
    const shim = createElectronShim({
        link, native: { knownFolder: () => null, shellOpen: async () => ({ ok: true }) },
        safeStorage: { isEncryptionAvailable: () => false },
        handshake: { v: 1, userData: folders.ud, token: TOKEN, httpPort: 0 },
        exit: () => {}, env: {},
    });
    assert.deepEqual(shim.soundDirs(), [folders.local, folders.dash]);
    shim.setSoundPort(5555);
    const win = new shim.electron.BrowserWindow();
    win.loadFile(path.join(RENDERER, 'audio.html'));
    const play = (src) => win.webContents.send('audio:play', { id: 's1', src, volume: 1, sinkId: 'default' });

    play(pathToFileURL(path.join(folders.local, 'air horn.mp3')).href);
    play(pathToFileURL(path.join(folders.dash, '12.mp3')).href);
    play('https://cdn.example.test/a.mp3');
    play(pathToFileURL(path.join(folders.ud, 'secret.mp3')).href);
    play(pathToFileURL(path.join(folders.local, 'sub', 'x.mp3')).href);
    await tick();
    const srcs = requests.filter((r) => r.method === 'sound.play').map((r) => r.params.src);
    assert.deepEqual(srcs, [
        'http://127.0.0.1:5555/sounds/air%20horn.mp3',
        'http://127.0.0.1:5555/sounds/12.mp3?from=dashboard',
        'https://cdn.example.test/a.mp3',
        pathToFileURL(path.join(folders.ud, 'secret.mp3')).href,
        pathToFileURL(path.join(folders.local, 'sub', 'x.mp3')).href,
    ]);
    assert.equal(requests[0].params.id, 's1');
    assert.equal(requests[0].params.volume, 1);
    const warns = notes.filter((n) => n.event === 'engine.log' && /sound/.test(n.data.message));
    assert.equal(warns.length, 1, 'other file:// URLs are logged once');
    assert.equal(warns[0].data.level, 'warn');
});

test('the token and the session values never appear in any logger or console output during these tests, and refusals were logged', () => {
    assert.ok(logged.length > 0, 'the server logged its refusals');
    assert.ok(sessionsSeen.size > 20, `session values were collected (${sessionsSeen.size})`);
    for (const line of logged) {
        assert.ok(!line.includes(TOKEN), `token in: ${line.slice(0, 120)}`);
        for (const v of sessionsSeen) assert.ok(!line.includes(v), 'a session value was logged');
    }
    assert.ok(logged.some((l) => /refused/.test(l)));
});
