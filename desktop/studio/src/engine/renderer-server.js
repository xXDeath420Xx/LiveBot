'use strict';
/*
 * studio-engine's page server (Task 2.3): serves Studio's renderer (src/renderer, unchanged) to the app's browser dock and
 * carries window.studio (src/renderer/studio-shim.js) over a WebSocket to main.js's ipcMain handlers.
 *
 *   createRendererServer({ token, port = 0, rendererDir, soundDirs = [], registry, onPush = registry.onPush, assetsDir?,
 *                          logger?, heartbeatMs = 30000 })
 *     -> Promise<{ port, close(), broadcast(channel, data), address(), dropClients(), _http }>
 *
 * Local security (spec 10.5). HTTP and WebSocket listen on 127.0.0.1 only. For every request, /auth included:
 *   - Host must be exactly 127.0.0.1:<port> (no localhost, no other name: DNS rebinding gets nothing)
 *   - an Origin header, when there is one, must be exactly http://127.0.0.1:<port>
 *   - GET /auth?t=<token> (the handshake's per-launch token, /^[A-Za-z0-9_-]{16,256}$/) issues a new random session value
 *     (32 bytes, hex) as `cf_t_<port>=<session>; HttpOnly; SameSite=Strict; Path=/` and redirects to /index.html. The
 *     token itself is never a cookie. A wrong or missing token is 403. Every other request needs a current session value
 *     (compared in constant time) in cf_t_<port>, or it is 403. Sessions live in memory only: a restart ends them all.
 *   - WS /ws: the session cookie, the Host check, and an Origin that must be present and right (browsers always send one).
 * The token and session values are never logged: refusals are logged with a reason only (no URL, no headers), at most once
 * a minute each.
 *
 * Routes (GET and HEAD; anything else 405):
 *   /, /index.html   index.html (any letter case) with its CSP meta given `connect-src ws://127.0.0.1:<port> 'self'` and
 *                    `media-src 'self'`, and <script src="/studio-shim.js"></script> put before the first script
 *   /session         204 with a current session, else 403 (the shim asks after its WebSocket fails, to tell "the engine
 *                    restarted, this session is gone" from "the engine is not up"; browsers hide the upgrade's status)
 *   /<file>          a file in rendererDir (path.resolve and realpath must stay inside it; '\', ':' or NUL: 403)
 *   /assets/...      only the brand icon and the two fonts the unchanged page and styles.css ask for as ../../assets/...
 *   /sounds/<name>   an audio file directly inside soundDirs, looked up in order (Sounds, then Dashboard sounds);
 *                    ?from=dashboard looks only in the second folder (the electron shim adds it for files from there, so
 *                    a local file with the same name as a dashboard file never stands in for it). The bridge's sound
 *                    player gets a session with /auth?t=<token> and sends its cookie (Task 2.10).
 * Every HTML response also carries `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`: the
 * dock loads the page top-level, and nothing may frame it.
 *
 * WebSocket messages (JSON, at most 4 MiB each):
 *   page -> engine  {id, call, payload}   only the CALLS of studio-shim.js (= preload.js, checked by a test) reach
 *                                         registry.invoke; anything else answers {ok:false, error:'unknown call',
 *                                         code:'unknown_channel'}, as does a channel nothing handles
 *   engine -> page  {id, result}          result is exactly what main.js's handle() returned
 *                   {push, data}          every dock webContents.send(channel, data) (registry.onPush), and broadcast();
 *                                         voice-level (many a second) is skipped for a client with over 1 MiB unsent
 * A ping goes to every client every heartbeatMs; a client that has not answered the previous one is terminated.
 */
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const { isAudioFile } = require('../main/sound');

const SHIM_FILE = path.join(__dirname, '..', 'renderer', 'studio-shim.js');
const ASSET_FILES = new Set(['icon.png', 'fonts/Geist-Variable.woff2', 'fonts/GeistMono-Variable.woff2']);
const TOKEN_RE = /^[A-Za-z0-9_-]{16,256}$/;
const MAX_SESSIONS = 16;   // the dock, the bridge's sound player, a reload or two; the oldest goes first
// The largest real call is triggers:save (at most 200 triggers of short, capped fields) or hotkeys:save (100 bindings):
// well under 1 MiB. The page uploads no files (no FileReader/base64 anywhere in src/renderer). 4 MiB leaves ~10x room.
const MAX_WS_MESSAGE = 4 * 1024 * 1024;
const SLOW_CLIENT_BYTES = 1024 * 1024;
const HIGH_RATE_PUSHES = new Set(['voice-level']);
const LOG_EVERY_MS = 60000;
const SHIM_TAG = '<script src="/studio-shim.js"></script>';
const UNKNOWN_CALL = Object.freeze({ ok: false, error: 'unknown call', code: 'unknown_channel' });
const HTML_HEADERS = { 'Content-Security-Policy': "frame-ancestors 'none'", 'X-Frame-Options': 'DENY' };

const TYPES = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
    '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.m4a': 'audio/mp4',
    '.aac': 'audio/aac', '.webm': 'audio/webm', '.flac': 'audio/flac',
};

const codeError = (code, message) => Object.assign(new Error(message), { code });

/** The CALLS and PUSHES string sets declared as `const CALLS = new Set([...])` in a source file (preload.js, studio-shim.js). */
function readAllowlists(src) {
    const strings = (name) => {
        const m = String(src).match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`));
        return m ? [...m[1].matchAll(/'([^'\\]+)'/g)].map((x) => x[1]) : [];
    };
    return { calls: strings('CALLS'), pushes: strings('PUSHES') };
}

/** Constant-time string equality (hashing first makes the lengths equal). */
function sameSecret(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

function cookieValue(header, name) {
    for (const part of String(header || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return null;
}

/** `full` is `root` itself or inside it (both already resolved). */
function inside(root, full) {
    const rel = path.relative(root, full);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** index.html for the dock: the CSP allows the shim's WebSocket (and its /session probe) and media, and the shim runs first. */
function rewriteIndex(html, port) {
    let out = html.replace(/(<meta http-equiv="Content-Security-Policy" content=")([^"]*)(")/i, (_m, a, csp, z) => {
        const add = (policy, directive, source) => {
            const re = new RegExp(`(^|;)\\s*${directive}\\s+([^;]*)`);
            return re.test(policy) ? policy.replace(re, (m) => `${m} ${source}`) : `${policy.replace(/;\s*$/, '')}; ${directive} ${source}`;
        };
        return a + add(add(csp, 'connect-src', `ws://127.0.0.1:${port} 'self'`), 'media-src', "'self'") + z;
    });
    const at = out.search(/<script\b/i);
    out = at < 0 ? out.replace(/<\/body>/i, `${SHIM_TAG}\n</body>`) : `${out.slice(0, at)}${SHIM_TAG}\n${out.slice(at)}`;
    return out;
}

async function createRendererServer({ token, port = 0, rendererDir, soundDirs = [], registry, onPush, assetsDir = null, logger = null, heartbeatMs = 30000 } = {}) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw codeError('bad_token', 'the page server needs the per-launch token');
    if (!registry || typeof registry.invoke !== 'function') throw codeError('bad_registry', 'the page server needs the ipcMain registry');
    const subscribe = onPush || registry.onPush;
    const root = fs.realpathSync(path.resolve(rendererDir));
    const sounds = soundDirs.map((d) => path.resolve(d));
    const allow = readAllowlists(fs.readFileSync(SHIM_FILE, 'utf8'));
    const CALLS = new Set(allow.calls);
    if (!CALLS.size) throw codeError('bad_shim', 'studio-shim.js has no CALLS list');

    const log = (level, message) => { try { logger?.[level]?.(message); } catch { /* never the server's problem */ } };
    const lastLog = new Map();
    function refuse(reason) {
        const now = Date.now();
        if (now - (lastLog.get(reason) || 0) < LOG_EVERY_MS) return;
        lastLog.set(reason, now);
        log('warn', `page server: refused a request (${reason})`);
    }

    let actualPort = 0;
    const expectedHost = () => `127.0.0.1:${actualPort}`;
    const expectedOrigin = () => `http://127.0.0.1:${actualPort}`;
    const cookieName = () => `cf_t_${actualPort}`;
    /** null when the request may go on, else the reason it may not. */
    function checkHeaders(req, { originRequired = false } = {}) {
        if (req.headers.host !== expectedHost()) return 'host';
        const origin = req.headers.origin;
        if (origin === undefined ? originRequired : origin !== expectedOrigin()) return 'origin';
        return null;
    }

    // ── sessions: /auth?t=<token> -> a random value for the cookie; never the token itself ──
    const sessions = [];
    function newSession() {
        const value = crypto.randomBytes(32).toString('hex');
        sessions.push(value);
        while (sessions.length > MAX_SESSIONS) sessions.shift();
        return value;
    }
    function hasSession(req) {
        const v = cookieValue(req.headers.cookie, cookieName());
        if (!v) return false;
        let ok = false;
        for (const s of sessions) ok = sameSecret(v, s) || ok;   // every one compared: no early exit
        return ok;
    }

    const BASE_HEADERS = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cross-Origin-Resource-Policy': 'same-origin' };
    const headersFor = (type) => (/^text\/html/.test(type) ? { ...BASE_HEADERS, ...HTML_HEADERS, 'Content-Type': type } : { ...BASE_HEADERS, 'Content-Type': type });
    function plain(res, status, text) {
        res.writeHead(status, headersFor('text/plain; charset=utf-8'));
        res.end(text);
    }
    function sendBody(req, res, type, body) {
        res.writeHead(200, { ...headersFor(type), 'Content-Length': Buffer.byteLength(body) });
        res.end(req.method === 'HEAD' ? undefined : body);
    }
    function sendFile(req, res, full) {
        let st;
        try { st = fs.statSync(full); } catch { plain(res, 404, 'Not found'); return; }
        if (!st.isFile()) { plain(res, 404, 'Not found'); return; }
        res.writeHead(200, { ...headersFor(TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream'), 'Content-Length': st.size });
        if (req.method === 'HEAD') { res.end(); return; }
        const stream = fs.createReadStream(full);
        stream.on('error', () => res.destroy());
        stream.pipe(res);
    }
    /** A decoded single path segment that can only name a file in one folder: no separators, dots-only, NUL or ':'. */
    const plainName = (name) => !!name && !/[\\/\0:]/.test(name) && !/^\.+$/.test(name);
    /** The real path of dir/name when it is a file directly inside dir (symlinks resolved), else null. */
    function fileIn(dir, name) {
        try {
            const realDir = fs.realpathSync(dir);
            const real = fs.realpathSync(path.join(dir, name));
            return path.dirname(real) === realDir && fs.statSync(real).isFile() ? real : null;
        } catch { return null; }
    }

    function serveStatic(req, res, rel) {
        // ':' would reach NTFS alternate data streams (index.html::$DATA is index.html without the rewrite)
        if (/[\\:\0]/.test(rel)) { refuse('path'); plain(res, 403, 'Forbidden'); return; }
        const full = path.resolve(root, `.${path.sep}${rel}`);
        if (!inside(root, full)) { refuse('path'); plain(res, 403, 'Forbidden'); return; }
        let real;
        try { real = fs.realpathSync(full); } catch { plain(res, 404, 'Not found'); return; }
        if (!inside(root, real)) { refuse('path'); plain(res, 403, 'Forbidden'); return; }
        if (path.relative(root, real).toLowerCase() === 'index.html') {
            let html;
            try { html = fs.readFileSync(real, 'utf8'); } catch { plain(res, 404, 'Not found'); return; }
            sendBody(req, res, TYPES['.html'], rewriteIndex(html, actualPort));
            return;
        }
        sendFile(req, res, real);
    }

    function serveAsset(req, res, rel) {
        if (!assetsDir || !ASSET_FILES.has(rel)) { plain(res, 404, 'Not found'); return; }
        sendFile(req, res, path.join(assetsDir, ...rel.split('/')));
    }

    function serveSound(req, res, rel, from) {
        if (rel && !plainName(rel)) { refuse('path'); plain(res, 403, 'Forbidden'); return; }
        if (!rel || !isAudioFile(rel)) { plain(res, 404, 'Not found'); return; }
        const dirs = from === 'dashboard' ? sounds.slice(1, 2) : sounds;
        for (const dir of dirs) {
            const full = fileIn(dir, rel);
            if (full) { sendFile(req, res, full); return; }
        }
        plain(res, 404, 'Not found');
    }

    function onRequest(req, res) {
        const bad = checkHeaders(req);
        if (bad) { refuse(bad); plain(res, 403, 'Forbidden'); return; }
        let url;
        let rel;
        try {
            url = new URL(req.url, 'http://127.0.0.1');
            rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
        } catch { refuse('path'); plain(res, 400, 'Bad request'); return; }

        if (url.pathname === '/auth') {
            if (req.method !== 'GET' || !sameSecret(url.searchParams.get('t'), token)) { refuse('token'); plain(res, 403, 'Forbidden'); return; }
            res.writeHead(302, { ...BASE_HEADERS, Location: '/index.html', 'Set-Cookie': `${cookieName()}=${newSession()}; HttpOnly; SameSite=Strict; Path=/` });
            res.end();
            return;
        }
        if (!hasSession(req)) { refuse('session'); plain(res, 403, 'Forbidden'); return; }
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { ...BASE_HEADERS, Allow: 'GET, HEAD' }); res.end(); return; }

        if (url.pathname === '/session') { res.writeHead(204, BASE_HEADERS); res.end(); return; }
        // the raw path, before decoding: an encoded separator never turns into a route boundary
        if (url.pathname.startsWith('/sounds/')) { serveSound(req, res, decodeURIComponent(url.pathname.slice('/sounds/'.length)), url.searchParams.get('from')); return; }
        if (url.pathname.startsWith('/assets/')) {
            const segs = url.pathname.slice('/assets/'.length).split('/').map((s) => decodeURIComponent(s));
            if (!segs.every(plainName)) { refuse('path'); plain(res, 403, 'Forbidden'); return; }
            serveAsset(req, res, segs.join('/'));
            return;
        }
        serveStatic(req, res, rel === '' ? 'index.html' : rel);
    }

    // ── WebSocket ──
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE });
    wss.on('error', (e) => log('error', `page server: WebSocket error (${e?.code || 'error'})`));
    const send = (ws, msg) => {
        if (ws.readyState !== ws.OPEN) return;
        let text;
        try { text = JSON.stringify(msg); } catch { text = JSON.stringify({ id: msg.id, result: { ok: false, error: 'The answer could not be sent', code: 'unencodable' } }); }
        if (text === undefined) return;
        ws.send(text);
    };

    async function answer(ws, msg) {
        const { id, call, payload } = msg;
        if (!CALLS.has(call)) { send(ws, { id, result: UNKNOWN_CALL }); return; }
        let result;
        try {
            result = await registry.invoke(call, payload);
        } catch (e) {
            if (e?.code === 'unknown_channel') result = UNKNOWN_CALL;
            else {
                log('warn', `page server: the ${call} call failed (${e?.code || e?.name || 'error'})`);
                result = { ok: false, error: 'Something went wrong in Studio', code: 'call_failed' };
            }
        }
        send(ws, { id, result });
    }

    wss.on('connection', (ws) => {
        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
        ws.on('error', () => {});
        ws.on('message', (data, isBinary) => {
            if (isBinary) return;
            let msg;
            try { msg = JSON.parse(String(data)); } catch { return; }
            if (!msg || typeof msg !== 'object' || (typeof msg.id !== 'number' && typeof msg.id !== 'string')) return;
            if (typeof msg.call !== 'string') { send(ws, { id: msg.id, result: { ok: false, error: 'bad message', code: 'bad_message' } }); return; }
            answer(ws, msg);
        });
    });

    const heartbeat = setInterval(() => {
        for (const ws of wss.clients) {
            if (!ws.isAlive) { ws.terminate(); continue; }
            ws.isAlive = false;
            try { ws.ping(); } catch { ws.terminate(); }
        }
    }, Math.max(10, Number(heartbeatMs) || 30000));
    heartbeat.unref();

    function broadcast(channel, data) {
        if (typeof channel !== 'string') return;
        let text;
        try { text = JSON.stringify({ push: channel, data }); } catch { return; }
        const skippable = HIGH_RATE_PUSHES.has(channel);
        for (const ws of wss.clients) {
            if (ws.readyState !== ws.OPEN) continue;
            if (skippable && ws.bufferedAmount > SLOW_CLIENT_BYTES) continue;   // a slow page misses meter frames, not state
            ws.send(text);
        }
    }

    const server = http.createServer(onRequest);
    server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => {});
        let reason = checkHeaders(req, { originRequired: true });
        if (!reason && !hasSession(req)) reason = 'session';
        let pathname = '';
        try { pathname = new URL(req.url, 'http://127.0.0.1').pathname; } catch { /* bad path */ }
        if (!reason && pathname !== '/ws') reason = 'path';
        if (reason) {
            refuse(`websocket ${reason}`);
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
    server.on('clientError', (_e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* gone */ } });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: Number(port) || 0 }, () => { server.off('error', reject); resolve(); });
    });
    // from now on an error is logged, never thrown at the process
    server.on('error', (e) => log('error', `page server: error (${e?.code || 'error'})`));
    actualPort = server.address().port;
    const unsubscribe = typeof subscribe === 'function' ? subscribe.call(registry, (channel, data) => broadcast(channel, data)) : null;

    let closing = null;
    return {
        port: actualPort,
        address: () => server.address(),
        broadcast,
        /** Cuts every page connection (the pages reconnect by themselves). */
        dropClients() { for (const ws of wss.clients) ws.terminate(); },
        /** The http.Server, for tests. */
        _http: server,
        close() {
            if (closing) return closing;
            clearInterval(heartbeat);
            if (typeof unsubscribe === 'function') unsubscribe();
            for (const ws of wss.clients) ws.terminate();
            closing = new Promise((resolve) => {
                wss.close();
                server.close(() => resolve());
                server.closeAllConnections?.();
            });
            return closing;
        },
    };
}

module.exports = { createRendererServer, readAllowlists, TOKEN_RE };
