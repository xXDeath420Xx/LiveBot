'use strict';
/*
 * Studio 0.2.24 (Wave H, gap #61): a local MCP server (Model Context Protocol, "Streamable HTTP" transport) so AI agents on this
 * PC can use a few CertiFried tools. Off by default. Hand-written JSON-RPC 2.0 on node:http; no extra dependency.
 *
 *   const s = createMcpServer({ logger, host = '127.0.0.1', port = 43394, getToken, listTools, callTool, version, now? })
 *     start() → Promise<{ port }>   listens on 127.0.0.1:<port> only (any other host is refused before listening;
 *                                    port 0 picks a free one for tests); rejects with code port_in_use when the port is taken
 *     stop()  → Promise
 *     status() { running, port, calls, lastCallAt, lockedUntil }
 *   listTools() → [{ name, description, inputSchema, write, on }]       (mcp.js: the catalogue with Studio's switches)
 *   callTool(name, args) → result object | throws { code, message }    (mcp.js: checks Studio's switch, then asks CertiFried)
 *
 * Who may talk to it (checked on every request, before the body is read; refusals are logged by reason only, never a header):
 *   - the connection comes from 127.0.0.1 / ::1 (it can only, as the listener is bound to 127.0.0.1; checked anyway)
 *   - no Origin header at all (browsers always send one, including "null" from sandboxed pages; AI apps do not) → else 403
 *   - Host is exactly 127.0.0.1:<port> or localhost:<port> (DNS rebinding) → else 403
 *   - Authorization: Bearer <token>, compared as SHA-256 digests with timingSafeEqual → else 401 with WWW-Authenticate.
 *     After 10 failures within a minute, every request is refused for 60 s (429).
 *   - POST /mcp with Content-Type application/json and a body of at most 64 KB; GET and DELETE /mcp answer 405 (no server
 *     stream, no sessions); anything else 404.
 *
 * JSON-RPC: initialize (protocol versions 2025-06-18, 2025-03-26, 2024-11-05; the client's when it is one of them), ping,
 * tools/list, tools/call, notifications/* (answered 202, no body). A batch (array) is refused (-32600). Unknown methods -32601.
 * tools/call answers { content: [{ type: 'text', text }], structuredContent?, isError } so a refused or failed tool is a tool
 * result the agent can read (with how to switch the tool on), not a protocol error.
 * The token is never logged, echoed or put in an error.
 */
const http = require('node:http');
const crypto = require('node:crypto');

const HOST = '127.0.0.1';
const PATH = '/mcp';
const MAX_BODY = 64 * 1024;
const FAIL_WINDOW_MS = 60_000;
const FAIL_LIMIT = 10;
const LOCK_MS = 60_000;
const VERSIONS = Object.freeze(['2025-06-18', '2025-03-26', '2024-11-05']);
const LATEST = VERSIONS[0];
const RPC = Object.freeze({ parse: -32700, invalid: -32600, method: -32601, params: -32602, internal: -32603 });
const BEARER = /^Bearer (\S{1,200})$/;

const digest = (s) => crypto.createHash('sha256').update(String(s), 'utf8').digest();
const clip = (s, n) => String(s ?? '').replace(/[\x00-\x1f]/g, ' ').slice(0, n);
const fail = (code, message) => Object.assign(new Error(message || code), { code });
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function createMcpServer({ logger = null, host = HOST, port = 43394, getToken = () => null, listTools = () => [], callTool = async () => ({}), version = '0.0.0', now = Date.now } = {}) {
    if (host !== HOST) throw fail('bad_host', 'The MCP server listens on 127.0.0.1 only');
    let server = null;
    let boundPort = null;
    const failures = [];
    let lockedUntil = 0;
    let calls = 0;
    let lastCallAt = null;
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[mcp] ${m}`, meta); } catch { /* ignore */ } };

    function locked() {
        const t = now();
        if (t < lockedUntil) return true;
        while (failures.length && failures[0] <= t - FAIL_WINDOW_MS) failures.shift();
        return false;
    }
    function tokenMatches(header) {
        const m = String(header || '').match(BEARER);
        const expected = getToken();
        if (!m || typeof expected !== 'string' || !expected) return false;
        return crypto.timingSafeEqual(digest(m[1]), digest(expected));
    }
    function noteFailure() {
        const t = now();
        failures.push(t);
        if (failures.length >= FAIL_LIMIT) { lockedUntil = t + LOCK_MS; failures.length = 0; log('warn', 'too many failed tokens: refusing all for 60 s'); }
    }

    function sendJson(res, status, body, headers = {}) {
        const text = body === undefined ? '' : JSON.stringify(body);
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers });
        res.end(text);
    }
    const plain = (res, status, message, headers = {}) => sendJson(res, status, { error: message }, headers);
    const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
    const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

    /** The guard every request passes before its body is read: null when it may go on, else [status, message, headers, reason]. */
    function guard(req) {
        const h = req.headers;
        if (!LOOPBACK.has(String(req.socket?.remoteAddress || ''))) return [403, 'Only this PC may connect.', {}, 'not_loopback'];
        if (h.origin !== undefined) return [403, 'Browsers may not connect to this server.', {}, 'origin_present'];
        const hostHeader = String(h.host || '').toLowerCase();
        if (hostHeader !== `127.0.0.1:${boundPort}` && hostHeader !== `localhost:${boundPort}`) return [403, 'Wrong Host.', {}, 'bad_host'];
        if (locked()) return [429, 'Too many wrong tokens. Try again in a minute.', { 'Retry-After': '60' }, 'locked_out'];
        if (!tokenMatches(h.authorization)) {
            noteFailure();
            return [401, 'The token is missing or not right. Copy it again from CertiFried Studio, Tools, AI tools (MCP).', { 'WWW-Authenticate': 'Bearer realm="certifried-studio"' }, 'auth_failed'];
        }
        return null;
    }

    function toolsList() {
        return listTools().map((t) => ({
            name: t.name,
            description: t.on ? t.description : `${t.description} (Switched off in CertiFried Studio: Tools, AI tools (MCP).)`,
            inputSchema: t.inputSchema,
            annotations: { readOnlyHint: !t.write, destructiveHint: !!t.write && /delete|take/.test(t.name), openWorldHint: false },
        }));
    }

    async function toolCall(params) {
        const name = typeof params?.name === 'string' ? params.name : '';
        const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : {};
        calls += 1; lastCallAt = now();
        try {
            const result = await callTool(name, args);
            const text = JSON.stringify(result ?? {}, null, 1);
            return { content: [{ type: 'text', text: text.length > 60_000 ? `${text.slice(0, 60_000)}…` : text }],
                structuredContent: result && typeof result === 'object' && !Array.isArray(result) ? result : { value: result ?? null }, isError: false };
        } catch (e) {
            log('info', 'tool refused or failed', { tool: clip(name, 40), code: clip(e?.code || 'failed', 40) });
            return { content: [{ type: 'text', text: clip(e?.message || 'The tool failed.', 400) }], isError: true };
        }
    }

    async function handleRpc(msg) {
        if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return rpcError(msg?.id, RPC.invalid, 'Invalid request');
        if (msg.id === undefined) return null;   // notifications/initialized, notifications/cancelled …: nothing to answer
        const { id, method, params } = msg;
        switch (method) {
            case 'initialize': {
                const asked = String(params?.protocolVersion || '');
                return rpcResult(id, {
                    protocolVersion: VERSIONS.includes(asked) ? asked : LATEST,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'certifried-studio', title: 'CertiFried Studio', version: String(version) },
                    instructions: 'Tools for the streamer\'s CertiFried channel bot. Tools that change something are off until the streamer switches them on in CertiFried Studio and in Studio Web. Loyalty points are a free tally with no cash value; YouTube viewers never earn points.',
                });
            }
            case 'ping': return rpcResult(id, {});
            case 'tools/list': return rpcResult(id, { tools: toolsList() });
            case 'tools/call': {
                if (!params || typeof params.name !== 'string') return rpcError(id, RPC.params, 'tools/call needs a tool name');
                return rpcResult(id, await toolCall(params));
            }
            default: return rpcError(id, RPC.method, `Method not found: ${clip(method, 60)}`);
        }
    }

    function onRequest(req, res) {
        const url = String(req.url || '').split('?')[0];
        if (url !== PATH) { req.resume(); return plain(res, 404, 'Not found.'); }
        const refused = guard(req);
        if (refused) {
            const [status, message, headers, reason] = refused;
            log('info', 'refused a request', { reason });
            req.resume();
            return plain(res, status, message, headers);
        }
        if (req.method === 'GET' || req.method === 'DELETE') { req.resume(); return plain(res, 405, 'This server has no event stream or sessions; POST JSON-RPC to /mcp.', { Allow: 'POST' }); }
        if (req.method !== 'POST') { req.resume(); return plain(res, 405, 'POST only.', { Allow: 'POST' }); }
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) { req.resume(); return plain(res, 415, 'Send Content-Type: application/json.'); }
        let size = 0;
        const chunks = [];
        let tooBig = false;
        req.on('data', (c) => {
            if (tooBig) return;
            size += c.length;
            if (size > MAX_BODY) { tooBig = true; plain(res, 413, 'Too big.', { Connection: 'close' }); req.resume(); } else chunks.push(c);
        });
        req.on('error', () => { /* the client went away */ });
        req.on('end', async () => {
            if (tooBig) return undefined;
            let msg;
            try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return sendJson(res, 400, rpcError(null, RPC.parse, 'Parse error')); }
            if (Array.isArray(msg)) return sendJson(res, 400, rpcError(null, RPC.invalid, 'Batches are not supported'));
            try {
                const out = await handleRpc(msg);
                if (out === null) { res.writeHead(202, { 'Cache-Control': 'no-store' }); return res.end(); }
                return sendJson(res, 200, out);
            } catch (e) {
                log('warn', 'request failed', { code: e?.code || null });
                return sendJson(res, 200, rpcError(msg?.id, RPC.internal, 'Internal error'));
            }
        });
        return undefined;
    }

    function start() {
        if (server) return Promise.resolve({ port: boundPort });
        return new Promise((resolve, reject) => {
            const s = http.createServer(onRequest);
            s.headersTimeout = 10_000;
            s.requestTimeout = 30_000;
            s.keepAliveTimeout = 5_000;
            s.maxConnections = 16;
            const onError = (e) => {
                s.close();
                const err = fail(e?.code === 'EADDRINUSE' ? 'port_in_use' : 'mcp_failed', e?.code === 'EADDRINUSE' ? `port ${port} is in use` : e?.message);
                log('warn', 'could not start', { code: err.code });
                reject(err);
            };
            s.once('error', onError);
            s.listen({ host: HOST, port, exclusive: true }, () => {
                s.off('error', onError);
                const addr = s.address();
                if (!addr || addr.address !== HOST) { s.close(); reject(fail('bad_host', 'The MCP server must listen on 127.0.0.1')); return; }
                s.on('error', (e) => log('warn', 'server error', { message: e?.message }));
                server = s;
                boundPort = addr.port;
                log('info', `listening on ${HOST}:${boundPort}`);
                resolve({ port: boundPort });
            });
        });
    }

    function stop() {
        const s = server;
        server = null;
        if (!s) return Promise.resolve();
        return new Promise((resolve) => { s.close(() => resolve()); s.closeAllConnections?.(); });
    }

    function status() {
        return { running: !!server, port: server ? boundPort : null, calls, lastCallAt, lockedUntil: lockedUntil > now() ? lockedUntil : null };
    }

    return { start, stop, status, address: () => (server ? server.address() : null) };
}

/** A new token: mcp_ + 32 random bytes, base64url. */
function generateMcpToken() {
    return `mcp_${crypto.randomBytes(32).toString('base64url')}`;
}

module.exports = { createMcpServer, generateMcpToken, MCP_VERSIONS: VERSIONS, MCP_PATH: PATH };
