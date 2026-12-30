// cf-edge (services/edge/edge.js): proxying, holding requests through a restart, failover, WebSocket upgrades, drain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createEdge, parseMembers, forwardHeaders, routeFor } from '../services/edge/edge.js';

// A port the tests bind later (a backend "restarting" 300-600 ms on) must stay free in between. Port 0 hands out an
// ephemeral port (32768-60999 on Linux), which another test's outgoing connection can take as its source port in
// that gap (CI, 2026-12-16: EADDRINUSE 127.0.0.1:37901). So pick below that range, where source ports never land.
const tryPort = (port) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(null));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(port)));
});
const freePort = async () => {
    for (let i = 0; i < 200; i++) {
        const port = await tryPort(20000 + Math.floor(Math.random() * 12000));
        if (port) return port;
    }
    throw new Error('no free port in 20000-31999');
};
const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: res.rawHeaders, body: Buffer.concat(chunks).toString() }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

async function setup({ holdMs = 3000, web = false } = {}) {
    const botPort = await freePort();
    const webPort = web ? await freePort() : null;
    const edgePort = await freePort();
    const logs = [];
    const edge = createEdge({ pools: { bot: `127.0.0.1:${botPort}`, web: web ? `127.0.0.1:${webPort}` : '' }, holdMs, retryMs: 50, log: (m) => logs.push(m) });
    await listen(edge.server, edgePort);
    return { edge, botPort, webPort, edgePort, logs };
}

function backend(handler) { return http.createServer(handler); }

test('parseMembers and routeFor', () => {
    assert.deepEqual(parseMembers('127.0.0.1:3011, 127.0.0.1:3012'), [{ host: '127.0.0.1', port: 3011 }, { host: '127.0.0.1', port: 3012 }]);
    assert.deepEqual(parseMembers(''), []);
    assert.throws(() => parseMembers('127.0.0.1:x'));
    const pools = { bot: { members: [1] }, web: { members: [1] } };
    assert.deepEqual(routeFor('GET', '/downloads/studio/latest.yml', pools), ['web', 'bot']);
    assert.deepEqual(routeFor('HEAD', '/downloads/studio/latest.yml?x=1', pools), ['web', 'bot']);
    assert.deepEqual(routeFor('GET', '/downloads/studio', pools), ['bot']);           // the page stays in the dashboard
    assert.deepEqual(routeFor('POST', '/downloads/studio/latest.yml', pools), ['bot']);
    assert.deepEqual(routeFor('GET', '/downloads/studio/latest.yml', { bot: { members: [1] }, web: { members: [] } }), ['bot']);
});

test('forwardHeaders drops hop-by-hop headers and keeps repeated ones', () => {
    const raw = ['Host', 'x', 'Connection', 'keep-alive, X-Foo', 'X-Foo', '1', 'Keep-Alive', 'timeout=5', 'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2', 'Transfer-Encoding', 'chunked'];
    assert.deepEqual(forwardHeaders(raw), ['Host', 'x', 'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2']);
    const up = ['Host', 'x', 'Connection', 'Upgrade', 'Upgrade', 'websocket'];
    assert.deepEqual(forwardHeaders(up, { keepUpgrade: true }), up);
});

test('proxies a request: status, body, repeated Set-Cookie, Host and forwarded headers untouched', async () => {
    const { edge, botPort, edgePort } = await setup();
    const be = backend((req, res) => {
        res.setHeader('Set-Cookie', ['a=1', 'b=2']);
        res.writeHead(201, { 'Content-Type': 'text/plain', 'X-Seen-Host': req.headers.host, 'X-Seen-XFF': req.headers['x-forwarded-for'] || '' });
        res.end(`hello ${req.url}`);
    });
    await listen(be, botPort);
    const r = await request(edgePort, { path: '/a?b=1', headers: { Host: 'certifriedmultitool.com', 'X-Forwarded-For': '203.0.113.9' } });
    assert.equal(r.status, 201);
    assert.equal(r.body, 'hello /a?b=1');
    assert.deepEqual(r.headers['set-cookie'], ['a=1', 'b=2']);
    assert.equal(r.headers['x-seen-host'], 'certifriedmultitool.com');
    assert.equal(r.headers['x-seen-xff'], '203.0.113.9');
    await close(be); await close(edge.server);
});

test('holds requests while the backend restarts, including a POST body, and answers once it is back', async () => {
    const { edge, botPort, edgePort, logs } = await setup({ holdMs: 5000 });
    const bodies = [];
    const be = backend((req, res) => {
        let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { bodies.push(b); res.end(`ok ${req.method} ${b}`); });
    });
    const t0 = Date.now();
    const pending = [request(edgePort, { path: '/' }), request(edgePort, { method: 'POST', path: '/api/x', body: 'payload', headers: { 'Content-Type': 'text/plain' } })];
    setTimeout(() => listen(be, botPort), 600);
    const [a, b] = await Promise.all(pending);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(b.body, 'ok POST payload');
    assert.deepEqual(bodies.filter((x) => x === 'payload'), ['payload']);   // delivered exactly once
    assert.ok(Date.now() - t0 >= 550);
    assert.ok(edge.stats.held >= 2);
    assert.ok(logs.some((l) => /not answering/.test(l)) && logs.some((l) => /is back after/.test(l)));
    await close(be); await close(edge.server);
});

test('gives up after the hold: 503 page for browsers, JSON for the API', async () => {
    const { edge, edgePort } = await setup({ holdMs: 300 });
    const page = await request(edgePort, { path: '/', headers: { Accept: 'text/html' } });
    assert.equal(page.status, 503);
    assert.equal(page.headers['retry-after'], '5');
    assert.match(page.headers['content-type'], /text\/html/);
    assert.match(page.body, /Back in a moment/);
    assert.equal(page.headers['cache-control'], 'no-store, no-transform', 'Cloudflare adds no script: the address may be a private one');
    const api = await request(edgePort, { path: '/api/health' });
    assert.equal(api.status, 503);
    assert.equal(JSON.parse(api.body).restarting, true);
    await close(edge.server);
});

test('download files go to cf-web, and to the dashboard when cf-web is down', async () => {
    const { edge, botPort, webPort, edgePort } = await setup({ web: true, holdMs: 2000 });
    const bot = backend((req, res) => res.end('from-bot'));
    const web = backend((req, res) => res.end('from-web'));
    await listen(bot, botPort);
    await listen(web, webPort);
    assert.equal((await request(edgePort, { path: '/downloads/studio/latest.yml' })).body, 'from-web');
    assert.equal((await request(edgePort, { path: '/downloads/studio' })).body, 'from-bot');
    assert.equal((await request(edgePort, { path: '/' })).body, 'from-bot');
    await close(web);
    assert.equal((await request(edgePort, { path: '/downloads/studio/latest.yml' })).body, 'from-bot');
    await close(bot); await close(edge.server);
});

test('retries a GET whose connection drops before any response', async () => {
    const { edge, botPort, edgePort } = await setup();
    let n = 0;
    const be = backend((req, res) => { n += 1; if (n === 1) { req.socket.destroy(); return; } res.end('second time'); });
    await listen(be, botPort);
    const r = await request(edgePort, { path: '/x' });
    assert.equal(r.status, 200);
    assert.equal(r.body, 'second time');
    assert.equal(edge.stats.retried, 1);
    await close(be); await close(edge.server);
});

test('does not retry a POST whose connection drops after it was sent', async () => {
    const { edge, botPort, edgePort } = await setup();
    let n = 0;
    const be = backend((req, res) => { n += 1; req.on('data', () => {}); req.on('end', () => req.socket.destroy()); });
    await listen(be, botPort);
    const r = await request(edgePort, { method: 'POST', path: '/api/x', body: 'once' });
    assert.equal(r.status, 502);
    assert.equal(n, 1);
    await close(be); await close(edge.server);
});

test('passes WebSocket upgrades through, holding them during a restart', async () => {
    const { edge, botPort, edgePort } = await setup({ holdMs: 3000 });
    const be = backend((req, res) => res.end());
    be.on('upgrade', (req, socket) => {
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        socket.on('data', (d) => socket.write(`echo:${d}`));
        socket.on('end', () => socket.end());   // upgraded sockets are half-open; a real ws server ends them too
    });
    setTimeout(() => listen(be, botPort), 300);
    const got = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: edgePort, path: '/stream/bot/ws', headers: { Connection: 'Upgrade', Upgrade: 'websocket' } });
        req.on('upgrade', (res, socket) => {
            socket.once('data', (d) => { resolve({ status: res.statusCode, data: String(d) }); socket.destroy(); });
            socket.write('ping');
        });
        req.on('error', reject);
        req.end();
    });
    assert.equal(got.status, 101);
    assert.equal(got.data, 'echo:ping');
    await close(be); await close(edge.server);
});

test('drain lets an in-flight request finish and refuses new connections', async () => {
    const { edge, botPort, edgePort } = await setup();
    const be = backend((req, res) => setTimeout(() => res.end('slow done'), 400));
    await listen(be, botPort);
    const slow = request(edgePort, { path: '/slow' });
    await new Promise((r) => setTimeout(r, 100));
    const drained = edge.drain(5000);
    const r = await slow;
    assert.equal(r.body, 'slow done');
    assert.equal(r.headers.connection, 'close');
    await drained;
    await assert.rejects(request(edgePort, { path: '/' }));
    await close(be);
});

test('/__edge/health reports the pools to this machine only', async () => {
    const { edge, edgePort } = await setup();
    const r = await request(edgePort, { path: '/__edge/health' });
    assert.equal(r.status, 200);
    const j = JSON.parse(r.body);
    assert.equal(j.ok, true);
    assert.ok(j.pools.bot);
    // Through nginx, for somebody outside: that it answers, not which ports and processes there are.
    const outside = await request(edgePort, { path: '/__edge/health', headers: { 'x-real-ip': '203.0.113.9' } });
    assert.deepEqual([outside.status, JSON.parse(outside.body)], [200, { ok: true }]);
    const cf = await request(edgePort, { path: '/__edge/cloudflare-5xx.html' });
    assert.equal(cf.status, 200);
    assert.match(cf.body, /::CLOUDFLARE_ERROR_500S_BOX::/);
    assert.match(cf.body, /Back in a moment/);
    await close(edge.server);
});
