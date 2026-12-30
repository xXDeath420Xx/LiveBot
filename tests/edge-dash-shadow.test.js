// cf-edge, reliability phase 2: the "dash" pool (cf-dashboard), bot-only routes, and shadow comparison of GET requests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createEdge, routeFor, parseDashRoutes, BOT_ONLY, pathTemplate, compareShadow, forwardHeaders } from '../services/edge/edge.js';

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const close = (server) => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
const get = (port, path, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
        let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    req.on('error', reject); req.end();
});
const until = async (fn, ms = 2000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };

test('routing: dash routes go to dash then bot; webhooks, WebSockets and the stream bot runtime never do', () => {
    const pools = { bot: { members: [1] }, web: { members: [] }, dash: { members: [1] } };
    const dashRoute = parseDashRoutes('/manage,/docs');
    assert.deepEqual(routeFor('GET', '/manage/123/leveling', pools, { dashRoute }), ['dash', 'bot']);
    assert.deepEqual(routeFor('POST', '/manage/123/leveling', pools, { dashRoute }), ['dash', 'bot']);
    assert.deepEqual(routeFor('GET', '/managed', pools, { dashRoute }), ['bot'], 'prefix means a path segment');
    assert.deepEqual(routeFor('GET', '/', pools, { dashRoute }), ['bot']);
    const all = parseDashRoutes('*');
    for (const p of ['/webhooks/twitch', '/twitch/eventsub', '/api/webhooks/kofi', '/stream/bot/ws', '/stream/bot/hook/api/x', '/socket.io/', '/throne/hook'])
        assert.deepEqual(routeFor('POST', p, pools, { dashRoute: all }), ['bot'], p);
    for (const p of ['/game', '/cfx/', '/cfx/api/v1/status', '/cfx-api/game']) assert.deepEqual(routeFor('GET', p, pools, { dashRoute: all }), ['dash', 'bot'], `${p}: the closed game's addresses are answered by the dashboard`);
    // Pages that show the runtime's live state (hub, feed) need the bot process; the rest stay dashboard pages.
    for (const p of ['/stream/bot', '/stream/bot/', '/stream/bot/devices', '/stream/bot/devices/link', '/stream/bot/automations', '/stream/bot/connections', '/stream/bot/dock/chat', '/stream/bot/dock/api/state'])
        assert.deepEqual(routeFor('GET', p, pools, { dashRoute: all }), ['bot'], p);
    // Studio Web part 2: the overlay pages and editors show whether each overlay is open in OBS, and Community shows live game
    // and media share state; all of it lives in the bot process.
    for (const p of ['/stream/bot/overlays', '/stream/bot/overlays/12', '/studio/web/alerts/12', '/studio/web/layout/3', '/stream/bot/community', '/stream/bot/community/media',
        '/stream/bot/api/chat-filters', '/stream/bot/api/giveaways/123/open', '/stream/bot/api/stats', '/stream/bot/api/labels', '/stream/bot/api/tip-links'])
        assert.deepEqual(routeFor('GET', p, pools, { dashRoute: all }), ['bot'], p);
    // a tip starts an alert, and the overlays are connected to the bot; the streamer's public "where to tip me" page is an ordinary page
    for (const s of ['patreon', 'shopify', 'throne']) assert.deepEqual(routeFor('POST', `/stream/bot/tips/${s}/${'a'.repeat(32)}`, pools, { dashRoute: all }), ['bot'], s);
    assert.deepEqual(routeFor('GET', '/stream/bot/tips/AbCdEfGh12345678', pools, { dashRoute: all }), ['dash', 'bot']);
    // the Discord Activities keep each watch session in the process that made it: page, API and media all go to the bot
    for (const p of ['/activity', '/activity/', '/activity/index.html', '/activity/api/watch/state', '/activity/api/watch/diag',
        '/activity/media/auZPqMQBGm99yzOGEnWLYMcy/3/index.m3u8', '/activity/media/img/abc/def/sig', '/activity/greenhouse'])
        for (const m of ['GET', 'POST']) assert.deepEqual(routeFor(m, p, pools, { dashRoute: all }), ['bot'], `${m} ${p}`);
    assert.deepEqual(routeFor('GET', '/activityx', pools, { dashRoute: all }), ['dash', 'bot'], 'a path segment, not a prefix');
    // the hub's own pages hold no live state (their scripts read /stream/bot/api) and stay dashboard pages
    for (const p of ['/stream/bot/music', '/stream/bot/botany', '/stream/bot/overlaysx', '/studio/web', '/studio/web/alerts', '/studio/web/layout', '/studio/web/live',
        '/studio/web/filters', '/studio/web/giveaways', '/studio/web/stats', '/studio/web/labels', '/studio/web/tips', '/studio/web/alertsx/1'])
        assert.deepEqual(routeFor('GET', p, pools, { dashRoute: all }), ['dash', 'bot'], p);
    assert.deepEqual(routeFor('GET', '/manage/1', { bot: { members: [1] } }, { dashRoute: all }), ['bot'], 'no dash pool configured');
    assert.ok(BOT_ONLY.test('/webhooks'));
});

test('templates and comparison', () => {
    assert.equal(pathTemplate('/manage/123456789012345678/x?y=1'), '/manage/:id/x');
    assert.equal(compareShadow({ status: 200, type: 'text/html; charset=utf-8', bytes: 50_000 }, { status: 200, type: 'text/html', bytes: 52_000 }), 'match');
    assert.equal(compareShadow({ status: 200, type: 'text/html', bytes: 50_000 }, { status: 200, type: 'text/html', bytes: 20_000 }), 'size');
    assert.equal(compareShadow({ status: 200, type: 'text/html', bytes: 1 }, { status: 500, type: 'text/html', bytes: 1 }), 'status');
    assert.equal(compareShadow({ status: 200 }, { status: 500, refused: true }), 'refused');
    assert.equal(compareShadow({ status: 200 }, { error: 'timeout' }), 'timeout');
});

test('clients cannot send X-CF-Shadow headers through the edge', () => {
    assert.deepEqual(forwardHeaders(['Host', 'a', 'X-CF-Shadow', 'forged', 'x-cf-shadow-refused', '1', 'Cookie', 'c']), ['Host', 'a', 'Cookie', 'c']);
});

test('a dash route is served by cf-dashboard and falls back to the bot pool when it is down', async () => {
    const [botPort, dashPort, edgePort] = [await freePort(), await freePort(), await freePort()];
    const bot = http.createServer((req, res) => res.end('bot'));
    const dash = http.createServer((req, res) => res.end('dash'));
    await listen(bot, botPort); await listen(dash, dashPort);
    const edge = createEdge({ pools: { bot: `127.0.0.1:${botPort}`, dash: `127.0.0.1:${dashPort}` }, dashRoutes: '/manage', holdMs: 1000, retryMs: 20 });
    await listen(edge.server, edgePort);
    try {
        assert.equal((await get(edgePort, '/manage/1')).body, 'dash');
        assert.equal((await get(edgePort, '/')).body, 'bot');
        await close(dash);
        assert.equal((await get(edgePort, '/manage/1')).body, 'bot', 'dash down: the in-process dashboard answers');
    } finally { await close(edge.server); await close(bot); }
});

test('shadow: the visitor gets the bot answer; a GET copy with the secret goes to dash and is compared', async () => {
    const [botPort, dashPort, edgePort] = [await freePort(), await freePort(), await freePort()];
    const seen = [];
    const bot = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(req.url.includes('big') ? 'x'.repeat(40_000) : 'page'); });
    const dash = http.createServer((req, res) => {
        seen.push({ url: req.url, shadow: req.headers['x-cf-shadow'], cookie: req.headers.cookie });
        res.setHeader('content-type', 'text/html');
        if (req.url.includes('writes')) res.setHeader('X-CF-Shadow-Refused', '1');
        res.end(req.url.includes('big') ? 'y' : 'page');
    });
    await listen(bot, botPort); await listen(dash, dashPort);
    const results = [];
    const edge = createEdge({ pools: { bot: `127.0.0.1:${botPort}`, dash: `127.0.0.1:${dashPort}` }, shadow: { secret: 's3cret', rate: 1, paths: '/manage', onResult: (r) => results.push(r) } });
    await listen(edge.server, edgePort);
    try {
        const r = await get(edgePort, '/manage/123456789012345678/page', { cookie: 'connect.sid=abc', 'x-cf-shadow': 'forged' });
        assert.equal(r.body, 'page');
        await until(() => results.length === 1);
        assert.equal(seen[0].shadow, 's3cret', 'the edge secret, never the forged header');
        assert.equal(seen[0].cookie, 'connect.sid=abc', 'same signed-in user');
        assert.equal(results[0].outcome, 'match');
        assert.equal(results[0].path, '/manage/:id/page');
        await get(edgePort, '/manage/1/big'); await until(() => results.length === 2);
        assert.equal(results[1].outcome, 'size');
        await get(edgePort, '/manage/1/writes'); await until(() => results.length === 3);
        assert.equal(results[2].outcome, 'refused');
        await get(edgePort, '/elsewhere'); await new Promise((r2) => setTimeout(r2, 100));
        assert.equal(results.length, 3, 'paths outside the shadow list are not replayed');
        assert.equal(edge.shadowStats.match, 1);
    } finally { await close(edge.server); await close(bot); await close(dash); }
});

test('configure(): the dash pool and its routes change without a restart (run.js re-reads .env)', async () => {
    const [botPort, dashPort, edgePort] = [await freePort(), await freePort(), await freePort()];
    const bot = http.createServer((req, res) => res.end('bot'));
    const dash = http.createServer((req, res) => res.end('dash'));
    await listen(bot, botPort); await listen(dash, dashPort);
    const edge = createEdge({ pools: { bot: `127.0.0.1:${botPort}` }, holdMs: 1000, retryMs: 20 });
    await listen(edge.server, edgePort);
    try {
        assert.equal((await get(edgePort, '/manage/1')).body, 'bot');
        edge.configure({ dash: `127.0.0.1:${dashPort}`, dashRoutes: '/manage' });
        assert.equal((await get(edgePort, '/manage/1')).body, 'dash');
        assert.equal((await get(edgePort, '/docs')).body, 'bot');
        edge.configure({ dashRoutes: '*' });
        assert.equal((await get(edgePort, '/docs')).body, 'dash');
        edge.configure({ dash: '' });
        assert.equal((await get(edgePort, '/docs')).body, 'bot', 'dash pool removed: everything back on the bot');
        assert.throws(() => edge.configure({ dash: 'nonsense:x' }));
    } finally { await close(edge.server); await close(bot); await close(dash); }
});
