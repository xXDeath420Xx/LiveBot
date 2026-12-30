/*
 * cf-edge: the front of certifriedmultitool.com (2026-11-21, reliability item 1).
 *
 * nginx sends every request for the site to 127.0.0.1:3001. Until now the bot process listened there itself, so
 * each promote closed the port for 7-20 s and Cloudflare answered 502 (that broke Studio's update check at
 * 08:05Z). cf-edge now owns :3001 and passes requests to the apps behind it:
 *
 *   pool "bot"  127.0.0.1:3011   the dashboard inside the bot process (index.js -> dashboard/server.js)
 *   pool "web"  127.0.0.1:3021   cf-web (services/web/server.js): Studio download files and the update feed
 *   pool "dash" 127.0.0.1:3013   cf-dashboard (services/dashboard/run.js, reliability phase 2): the dashboard without a
 *                                gateway session. It gets the routes named in CF_EDGE_DASH_ROUTES (falling back to "bot"),
 *                                and, while it is being proved, shadow copies of sampled GET requests (maybeShadow).
 *
 * When no member of a pool accepts a connection (a restart), cf-edge HOLDS the request and retries every 250 ms
 * for up to CF_EDGE_HOLD_MS (45 s, under Cloudflare's 100 s and nginx's 300 s), so a promote shows as a slow
 * answer instead of an error. A request that arrives while its pool is down never reaches a dying process: the
 * backends stop accepting (server.close) before they exit. Only if the hold runs out does the visitor get the
 * "Back in a moment" page (503, Retry-After), JSON for API callers.
 *
 * Safe to retry: a request body is not read until the upstream connection is up, so a refused connection can be
 * retried for any method. A connection that drops after the request went out is retried only for GET/HEAD/OPTIONS
 * with no response bytes sent yet; anything else answers 502 (with the page).
 *
 * Runs under pm2 in cluster mode (2 workers sharing :3001, ecosystem.config.cjs). `pm2 reload cf-edge` replaces
 * them one at a time: a new worker says process.send('ready') once it listens (wait_ready), then the old one
 * stops accepting, finishes what it is serving and exits. No dependencies beyond Node itself, on purpose: this
 * process should almost never need a restart.
 *
 * Tested in tests/edge-proxy.test.js.
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fromThisMachine } from '../../utils/local-request.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS']);
// Hop-by-hop headers (RFC 9110 §7.6.1) are not forwarded; Node frames each side's body itself.
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade']);

/** Parse "host:port,host:port" into [{ host, port }]. */
export function parseMembers(spec) {
    return String(spec || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
        const i = s.lastIndexOf(':');
        const host = i > 0 ? s.slice(0, i).replace(/^\[|\]$/g, '') : '127.0.0.1';
        const port = Number(i >= 0 ? s.slice(i + 1) : s);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad upstream "${s}"`);
        return { host, port };
    });
}

/**
 * Which pool serves a request. Studio download files (not the page /downloads/studio itself) go to "web" when it
 * is up and fall back to "bot"; everything else goes to "bot".
 */
export const DOWNLOAD_FILE = /^\/downloads\/studio\/[^/?#]+$/;
// Bot work that arrives over HTTP stays in the bot process whatever CF_EDGE_DASH_ROUTES says: webhooks (Twitch EventSub,
// Kick, Ko-fi, Fourthwall, Throne, Discord), the stream bot runtime and its WebSockets, socket.io (CAH).
// Also the stream bot pages that show live state from the runtime's hub or feed (2026-11-22): the overview, Devices,
// Automations and the OBS docks. Served by cf-dashboard they read an empty hub, so a connected Studio showed Offline
// and the docks got no live events. The other stream bot pages stay dashboard pages.
// Studio Web part 2 (2026-11-22): the overlay pages and editors (/stream/bot/overlays, /studio/web/alerts/:id and
// /studio/web/layout/:id) and the Community pages (media share and games state) read the same live state, so a connected
// overlay showed "Not open in OBS"; they go to the bot process too. The hub's list pages read /stream/bot/api.
// Tips from Patreon, Shopify and Throne (/stream/bot/tips/<service>/<key>, 2026-12-29): an alert only plays where the overlays are
// connected. The public "where to tip me" page (/stream/bot/tips/<key>) is an ordinary page.
// Watch Together and Greenhouse, the Discord Activities (/activity, 2026-11-25): a watch session lives in the memory of
// the process that made it (core/activities/watch/registry.js), so with two cf-dashboard workers every other playlist
// or segment request answered 410 "gone" and the player looped on "Reconnecting to the film".
export const BOT_ONLY = /^\/(?:(webhooks?|api\/webhooks?|twitch\/eventsub|eventsub|kick\/webhook|kofi|ko-fi|fourthwall\/webhook|throne|interactions|socket\.io|cah|activity|stream\/bot\/(ws|hook|api|overlay|overlays|community|widget-frame|deck|dock|devices|automations|connections|tips\/(?:patreon|shopify|throne))|studio\/web\/(alerts|layout)\/[^/]+)(\/|$)|stream\/bot\/?$)/;
/** "prefix,prefix" (or "*" for every route that is not BOT_ONLY) -> matcher */
export function parseDashRoutes(spec) {
    const list = String(spec || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (list.includes('*')) return () => true;
    return (p) => list.some((x) => p === x || p.startsWith(x.endsWith('/') ? x : `${x}/`));
}
export function routeFor(method, url, pools, { dashRoute = () => false } = {}) {
    const p = String(url || '/').split('?')[0];
    if ((method === 'GET' || method === 'HEAD') && DOWNLOAD_FILE.test(p) && pools.web?.members.length) return ['web', 'bot'];
    if (pools.dash?.members.length && !BOT_ONLY.test(p) && dashRoute(p, method)) return ['dash', 'bot'];
    return ['bot'];
}

/** Path for logs and counters: snowflakes and other long numbers become :id, no query string. */
export function pathTemplate(url) {
    return String(url || '/').split('?')[0].replace(/\/\d{5,20}(?=\/|$)/g, '/:id').slice(0, 160);
}
/** Compare the visitor's answer with the shadow one: match | status | type | size | refused | error | timeout. */
export function compareShadow(primary, shadow) {
    if (shadow.error) return shadow.error;
    if (shadow.refused) return 'refused';
    if (primary.status !== shadow.status) return 'status';
    const t = (x) => String(x || '').split(';')[0].trim();
    if (t(primary.type) !== t(shadow.type)) return 'type';
    const a = primary.bytes, b = shadow.bytes;
    if (Math.abs(a - b) > Math.max(2048, 0.15 * Math.max(a, b))) return 'size';
    return 'match';
}

/** Strip hop-by-hop headers from a rawHeaders array (plus any named in Connection). */
export function forwardHeaders(raw, { keepUpgrade = false } = {}) {
    const named = new Set();
    for (let i = 0; i < raw.length; i += 2) {
        if (raw[i].toLowerCase() === 'connection') for (const t of String(raw[i + 1]).split(',')) named.add(t.trim().toLowerCase());
    }
    const out = [];
    for (let i = 0; i < raw.length; i += 2) {
        const k = raw[i].toLowerCase();
        if (k.startsWith('x-cf-shadow')) continue;     // only the edge sets these (shadow requests)
        if (keepUpgrade && (k === 'connection' || k === 'upgrade')) { out.push(raw[i], raw[i + 1]); continue; }
        if (HOP.has(k) || (named.has(k) && !keepUpgrade)) continue;
        out.push(raw[i], raw[i + 1]);
    }
    return out;
}

const wantsJson = (req) => {
    const p = String(req.url || '').split('?')[0];
    const accept = String(req.headers.accept || '');
    return p.startsWith('/api/') || p.startsWith('/stream/') || (accept.includes('application/json') && !accept.includes('text/html'));
};

let pageCache = null;
function backPage() {
    if (pageCache === null) {
        try { pageCache = fs.readFileSync(path.join(HERE, 'back-in-a-moment.html')); } catch { pageCache = Buffer.from('<!doctype html><title>Back in a moment</title><p>CertiFried is restarting. Back in a moment.</p>'); }
    }
    return pageCache;
}

/**
 * @param {object} opts
 * @param {Record<string, string>} opts.pools  pool name -> "host:port,host:port"
 * @param {number} [opts.holdMs=45000]  how long a request waits for its pool
 * @param {number} [opts.retryMs=250]
 * @param {(msg: string, extra?: object) => void} [opts.log]
 * @param {string} [opts.dashRoutes]  CF_EDGE_DASH_ROUTES: route prefixes served by the "dash" pool ("*" = all)
 * @param {object} [opts.shadow]      { secret, rate (0..1), paths: "prefix,prefix", max, timeoutMs, onResult(rec) }
 */
export function createEdge({ pools: poolSpec, holdMs = 45_000, retryMs = 250, log = () => {}, dashRoutes = '', shadow = null } = {}) {
    let dashRoute = parseDashRoutes(dashRoutes);
    let shadowPath = parseDashRoutes(shadow?.paths || '');
    const pools = {};
    for (const [name, spec] of Object.entries(poolSpec || {})) {
        pools[name] = { name, members: parseMembers(spec).map((m) => ({ ...m, downUntil: 0 })), rr: 0, outageSince: 0, held: 0, timedOut: 0 };
    }
    const stats = { requests: 0, held: 0, timedOut: 0, upstreamErrors: 0, retried: 0, websockets: 0 };
    const shadowStats = { sent: 0, skipped: 0, unavailable: 0, inflight: 0, match: 0, size: 0, status: 0, type: 0, refused: 0, error: 0, timeout: 0 };
    let draining = false;
    let inflight = 0;
    const sockets = new Set();      // upgraded (WebSocket) connections, for shutdown

    function pick(pool) {
        const now = Date.now();
        const n = pool.members.length;
        for (let k = 0; k < n; k++) {
            const m = pool.members[(pool.rr + k) % n];
            if (m.downUntil <= now) { pool.rr = (pool.rr + k + 1) % n; return m; }
        }
        return null;
    }
    function markDown(pool, m) {
        m.downUntil = Date.now() + 1000;
        if (!pool.outageSince && pool.members.every((x) => x.downUntil > Date.now())) {
            pool.outageSince = Date.now();
            log(`[edge] pool ${pool.name} is not answering; holding requests for up to ${Math.round(holdMs / 1000)} s`);
        }
    }
    function markUp(pool, m) {
        m.downUntil = 0;
        if (pool.outageSince) {
            log(`[edge] pool ${pool.name} is back after ${((Date.now() - pool.outageSince) / 1000).toFixed(1)} s`, { held: pool.held, timedOut: pool.timedOut });
            pool.outageSince = 0; pool.held = 0; pool.timedOut = 0;
        }
    }

    /** Connect a raw TCP socket to some member of the first pool (in order) that answers before the deadline. */
    function connectAny(names, deadline, isGone) {
        return new Promise((resolve) => {
            let held = false;
            const attempt = () => {
                if (isGone()) return resolve(null);
                for (const name of names) {
                    const pool = pools[name];
                    if (!pool) continue;
                    const m = pick(pool);
                    if (!m) continue;
                    const sock = net.connect({ host: m.host, port: m.port });
                    sock.setNoDelay(true);
                    const fail = () => { sock.destroy(); markDown(pool, m); setImmediate(attempt); };
                    sock.once('error', fail);
                    sock.once('connect', () => { sock.removeListener('error', fail); markUp(pool, m); resolve({ sock, pool, member: m }); });
                    return;
                }
                // nothing up right now
                if (!held) {
                    held = true; stats.held++;
                    for (const name of names) if (pools[name]?.outageSince) pools[name].held++;
                }
                if (Date.now() >= deadline) {
                    stats.timedOut++;
                    for (const name of names) if (pools[name]?.outageSince) pools[name].timedOut++;
                    return resolve(null);
                }
                setTimeout(attempt, retryMs);
            };
            attempt();
        });
    }

    function sendBack(req, res, status, why) {
        if (res.headersSent) { res.destroy(); return; }
        const headers = { 'Cache-Control': 'no-store', 'Retry-After': '5', 'X-CF-Edge': why };
        if (draining) headers.Connection = 'close';
        if (wantsJson(req)) {
            res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'CertiFried is restarting. Try again in a few seconds.', restarting: true, retryAfter: 5 }));
            return;
        }
        // no-transform: Cloudflare adds no script here; this page also answers at private addresses (config/visitor-counter.js).
        res.writeHead(status, { ...headers, 'Cache-Control': 'no-store, no-transform', 'Content-Type': 'text/html; charset=utf-8' });
        res.end(req.method === 'HEAD' ? undefined : backPage());
    }

    /** Which processes are up, with counts: for scripts/deploy.sh and the operator on this machine. Everybody else learns that the edge answers. */
    function edgeHealth(req, res) {
        const out = { ok: true };
        if (fromThisMachine(req)) Object.assign(out, edgeDetails());
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(out));
    }

    function edgeDetails() {
        const out = { draining, pools: {} };
        for (const p of Object.values(pools)) {
            out.pools[p.name] = { members: p.members.map((m) => `${m.host}:${m.port}`), up: p.members.filter((m) => m.downUntil <= Date.now()).length, outageSince: p.outageSince ? new Date(p.outageSince).toISOString() : null };
        }
        out.stats = stats;
        if (shadow) out.shadow = { rate: shadow.rate, ...shadowStats };
        return out;
    }

    async function handle(req, res) {
        stats.requests++;
        if (req.url === '/__edge/health') return edgeHealth(req, res);
        // The page Cloudflare shows for 5xx when it cannot reach the server at all (zone Error Pages, 500_errors).
        // Cloudflare fetches it once when the setting is saved and requires its ::CLOUDFLARE_ERROR_500S_BOX:: token.
        if (req.url === '/__edge/cloudflare-5xx.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(String(backPage()).replace('<!--CLOUDFLARE_DETAILS-->', '<div class="cf-box">::CLOUDFLARE_ERROR_500S_BOX::</div>'));
            return undefined;
        }
        inflight++;
        let done = false;
        const finish = () => { if (!done) { done = true; inflight--; } };
        res.on('close', finish);
        let gone = false;
        req.on('aborted', () => { gone = true; });
        res.on('close', () => { if (!res.writableFinished) gone = true; });

        const names = routeFor(req.method, req.url, pools, { dashRoute });
        const deadline = Date.now() + holdMs;
        for (let tries = 0; ; tries++) {
            const up = await connectAny(names, deadline, () => gone);
            if (gone) return;
            if (!up) return sendBack(req, res, 503, 'hold-timeout');
            const result = await forward(req, res, up, () => gone);
            if (result === 'ok' && !gone && up.pool.name === 'bot') maybeShadow(req, res);
            if (result === 'ok' || gone) return;
            // the connection broke before any response byte: retry where that is safe
            stats.upstreamErrors++;
            if (result === 'retry' && IDEMPOTENT.has(req.method) && tries < 20 && Date.now() < deadline) { stats.retried++; continue; }
            return sendBack(req, res, 502, 'upstream-error');
        }
    }

    function forward(req, res, { sock }, isGone) {
        return new Promise((resolve) => {
            const headers = forwardHeaders(req.rawHeaders);
            const upReq = http.request({ method: req.method, path: req.url, headers, createConnection: () => sock, setHost: false });
            let responded = false;
            upReq.on('response', (upRes) => {
                responded = true;
                const out = forwardHeaders(upRes.rawHeaders);
                if (draining) out.push('Connection', 'close');
                try { res.writeHead(upRes.statusCode, upRes.statusMessage, out); } catch { upRes.resume(); return resolve('ok'); }
                res.cfPrimary = { status: upRes.statusCode, type: upRes.headers['content-type'] || '', bytes: 0 };
                upRes.on('data', (c) => { res.cfPrimary.bytes += c.length; });
                upRes.pipe(res);
                upRes.on('error', () => { res.destroy(); });
                res.on('close', () => { if (!upRes.complete) upRes.destroy(); });
                upRes.on('end', () => resolve('ok'));
                upRes.on('close', () => resolve('ok'));
            });
            upReq.on('error', () => {
                if (responded) { res.destroy(); return resolve('ok'); }
                resolve('retry');   // handle() retries only idempotent methods
            });
            if (isGone()) { upReq.destroy(); return resolve('ok'); }
            // GET/HEAD/OPTIONS normally carry no body; others are streamed only now that the upstream is connected.
            if (req.readableEnded) upReq.end();
            else req.pipe(upReq);
        });
    }

    /**
     * After the visitor got the bot pool's answer: replay a sample of GET requests to the dash pool with X-CF-Shadow
     * and compare. Never holds or retries, at most shadow.max at once per worker; the shadow answer is discarded.
     */
    function maybeShadow(req, res) {
        if (!shadow?.secret || req.method !== 'GET' || !res.cfPrimary || !pools.dash?.members.length) return;
        const p = String(req.url || '/').split('?')[0];
        if (BOT_ONLY.test(p) || DOWNLOAD_FILE.test(p) || !shadowPath(p)) return;
        if (Math.random() >= (shadow.rate ?? 0)) return;
        if (shadowStats.inflight >= (shadow.max ?? 4)) { shadowStats.skipped++; return; }
        const m = pick(pools.dash);
        if (!m) { shadowStats.unavailable++; return; }
        const primary = { ...res.cfPrimary };
        const t0 = Date.now();
        let finished = false;
        shadowStats.inflight++; shadowStats.sent++;
        const done = (sh) => {
            if (finished) return;
            finished = true;
            shadowStats.inflight--;
            const outcome = compareShadow(primary, sh);
            shadowStats[outcome] = (shadowStats[outcome] || 0) + 1;
            try { shadow.onResult?.({ at: new Date().toISOString(), path: pathTemplate(req.url), outcome, primary, shadow: sh, ms: Date.now() - t0 }); } catch { /* logging only */ }
        };
        const headers = forwardHeaders(req.rawHeaders);
        headers.push('X-CF-Shadow', shadow.secret);
        const sreq = http.request({ host: m.host, port: m.port, method: 'GET', path: req.url, headers, setHost: false, timeout: shadow.timeoutMs ?? 20_000 });
        sreq.on('response', (sres) => {
            const sh = { status: sres.statusCode, type: sres.headers['content-type'] || '', bytes: 0, refused: !!sres.headers['x-cf-shadow-refused'] };
            sres.on('data', (c) => { sh.bytes += c.length; if (sh.bytes > 8 << 20) sres.destroy(); });
            sres.on('end', () => done(sh));
            sres.on('close', () => done(sh));
            sres.on('error', () => done({ error: 'error' }));
        });
        sreq.on('timeout', () => { done({ error: 'timeout' }); sreq.destroy(); });
        sreq.on('error', () => done({ error: 'error' }));
        sreq.end();
    }

    async function handleUpgrade(req, socket, head) {
        stats.websockets++;
        let gone = false;
        socket.on('error', () => { gone = true; socket.destroy(); });
        socket.on('close', () => { gone = true; });
        const up = await connectAny(['bot'], Date.now() + holdMs, () => gone);
        if (gone) { up?.sock.destroy(); return; }
        if (!up) { socket.end('HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return; }
        const { sock } = up;
        const raw = forwardHeaders(req.rawHeaders, { keepUpgrade: true });
        let headText = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
        for (let i = 0; i < raw.length; i += 2) headText += `${raw[i]}: ${raw[i + 1]}\r\n`;
        sock.write(headText + '\r\n');
        if (head?.length) sock.write(head);
        sockets.add(socket);
        const close = () => { sockets.delete(socket); socket.destroy(); sock.destroy(); };
        sock.on('error', close); sock.on('close', close);
        socket.on('close', close);
        sock.pipe(socket); socket.pipe(sock);
    }

    const server = http.createServer((req, res) => { handle(req, res).catch(() => { try { sendBack(req, res, 502, 'edge-error'); } catch { /* gone */ } }); });
    server.on('upgrade', (req, socket, head) => { handleUpgrade(req, socket, head).catch(() => socket.destroy()); });
    server.on('clientError', (err, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else socket.destroy(); });
    // nginx keeps upstream connections open for up to 60 s; closing ours sooner races its next request (a 502 for
    // a POST nginx will not retry). Keep them longer than nginx does.
    server.keepAliveTimeout = 75_000;
    server.headersTimeout = 76_000;
    server.requestTimeout = 0;          // uploads and long responses are bounded by nginx (300 s), not here

    /** Stop accepting, let current requests finish (up to graceMs), then close what is left. */
    function drain(graceMs = 20_000) {
        draining = true;
        return new Promise((resolve) => {
            server.close(() => resolve());
            server.closeIdleConnections?.();
            const t0 = Date.now();
            const tick = setInterval(() => {
                server.closeIdleConnections?.();
                if (inflight <= 0 || Date.now() - t0 > graceMs) {
                    clearInterval(tick);
                    for (const s of sockets) s.destroy();
                    server.closeAllConnections?.();
                    resolve();
                }
            }, 100);
            tick.unref?.();
        });
    }

    /**
     * Change the dash pool, its routes and the shadow sample without a restart (run.js re-reads .env every 10 s), so
     * moving routes to cf-dashboard, or back, is an .env edit. Members keep their state when the spec is unchanged.
     */
    function configure({ dash, dashRoutes: routes, shadowRate, shadowPaths } = {}) {
        if (dash !== undefined) {
            const spec = String(dash || '');
            const cur = pools.dash ? pools.dash.members.map((m) => `${m.host}:${m.port}`).join(',') : '';
            if (spec !== cur) {
                if (!spec) delete pools.dash;
                else pools.dash = { name: 'dash', members: parseMembers(spec).map((m) => ({ ...m, downUntil: 0 })), rr: 0, outageSince: 0, held: 0, timedOut: 0 };
            }
        }
        if (routes !== undefined) dashRoute = parseDashRoutes(routes);
        if (shadow && shadowRate !== undefined) shadow.rate = Math.min(1, Math.max(0, Number(shadowRate) || 0));
        if (shadow && shadowPaths !== undefined) { shadow.paths = shadowPaths; shadowPath = parseDashRoutes(shadowPaths); }
    }

    return { server, pools, stats, shadowStats, drain, configure, get inflight() { return inflight; } };
}
