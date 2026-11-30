/*
 * Vault relay client: what the dashboard instances (cf-dashboard, 2 pm2 cluster workers) use to reach the relay inside
 * CertiFriedUtility (core/vault-relay/relay.js) on 127.0.0.1:VAULT_RELAY_PORT (default 4652), with the bearer token.
 *
 *   relayStatus()                                         -> { status: 200, online, live, folderBytes, freeBytes, reportedAt }
 *   relayChunk(uploadId, { offset, sha256, length, stream }) -> { status: 200, offset } | { status: 409, offset }
 *                                                            | { status: 503, reason: 'offline'|'live'|'busy' }
 *                                                            | { status: 502, reason: 'write_failed' } | { status: 4xx, reason }
 *   relayFinalize(uploadId)                               -> { status: 200, finalName } | { status: 409, offset } | { status: 503, reason } ...
 *   relayAbandon(uploadId)                                -> { status: 202, queued: true } ...
 *
 * Any connection error, timeout, unset token or unreadable answer -> { status: 503, reason: 'offline' }. Never throws.
 * A misconfiguration must not pass for "the PC is offline", so these are logged (logger.warn, at most once a minute per
 * reason): VAULT_RELAY_TOKEN unset, the relay refusing the token (401), an unreadable answer, and any status the relay
 * does not normally give (anything but 200/202/400/404/409/411/413/502/503). The route maps those to "retrying".
 *
 * relayChunk sends "Expect: 100-continue" and pipes `stream` (the sender's request body) into the relay, without
 * buffering it, only once the relay says continue (when the receiver fetches the body). If the relay answers first
 * (409, 502, 503, ...), nothing of the body was read; if it answers after part of it, the stream is unpiped. Either
 * way the stream is left paused and unfinished: the caller answers the sender and should close that connection
 * (Connection: close). An answer that arrived always wins over a later write error on the request (EPIPE / ECONNRESET
 * once the relay is done with the connection); only "no answer at all" is offline. If `stream` errors
 * (the sender went away), the relay request is destroyed, so the relay drops the job and nothing advances.
 *
 *   createRelayClient({ port, token, host, timeoutMs, logger, now }) -> the same functions, for tests or another port.
 *   logger: an object with warn(), or a function resolving to one; null (the default here) logs nothing. The module's
 *   own functions (relayStatus, ...) log through utils/logger.js, loaded on the first warning.
 */
import http from 'node:http';

const OFFLINE = Object.freeze({ status: 503, reason: 'offline' });
const MAX_ANSWER_BYTES = 64 * 1024;
const KNOWN_STATUS = new Set([200, 202, 400, 404, 409, 411, 413, 502, 503]);
const WARN_EVERY_MS = 60_000;

export function createRelayClient({
    port = () => Number(process.env.VAULT_RELAY_PORT) || 4652,
    token = () => process.env.VAULT_RELAY_TOKEN,
    host = '127.0.0.1',
    // An IDLE limit: no byte either way for this long. A chunk body moves at the sender's speed, so nothing may bound
    // the whole request; the relay bounds each quiet phase itself (30 s to take the job, 60 s with no body byte, 120 s
    // to ack after the last byte). This only catches a stuck relay.
    timeoutMs = 180_000,
    logger = null,
    now = () => Date.now(),
} = {}) {
    const val = (v) => (typeof v === 'function' ? v() : v);
    const warned = new Map();   // reason -> when it was last logged
    let loggerP = null;
    function warnOnce(reason, message) {
        if (!logger) return;
        const t = now();
        const last = warned.get(reason);
        if (last !== undefined && t - last < WARN_EVERY_MS) return;
        warned.set(reason, t);
        if (!loggerP) loggerP = Promise.resolve().then(() => (typeof logger === 'function' ? logger() : logger)).catch(() => null);
        loggerP.then((l) => { try { l?.warn?.(`[VaultRelay client] ${message}`); } catch { /* never */ } }).catch(() => {});
    }
    // What a relay answer says about the setup; only the odd ones are logged.
    function checkStatus(status, method, path) {
        if (status === 401) warnOnce('unauthorised', 'the relay refused the token (401): VAULT_RELAY_TOKEN differs between the dashboard and CertiFriedUtility. Senders see "retrying".');
        else if (!KNOWN_STATUS.has(status)) warnOnce(`status_${status}`, `the relay answered ${status} to ${method} ${path.replace(/[0-9a-f]{32}/g, ':id')}. Senders see "retrying".`);
    }

    function call(method, path, { headers = {}, stream = null, timeout = timeoutMs } = {}) {
        return new Promise((resolve) => {
            const tok = val(token);
            if (!tok) {
                warnOnce('no_token', 'VAULT_RELAY_TOKEN is not set for the dashboard: every relay call answers "offline", so no send-to-my-PC upload can move.');
                return resolve({ ...OFFLINE });
            }
            let settled = false;
            let req = null;
            let answered = false;   // the relay's response has started: its status and body decide, not write errors
            let timer = null;
            const done = (r) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (stream) {
                    try { stream.unpipe(req); } catch { /* not piped */ }
                    stream.off?.('error', onStreamError); stream.off?.('close', onStreamClose); stream.off?.('data', progress);
                }
                resolve(r);
            };
            // (Re)armed whenever a byte moves: the body going up, the answer coming back.
            const progress = () => {
                if (settled) return;
                clearTimeout(timer);
                timer = setTimeout(() => { done({ ...OFFLINE }); req?.destroy(); }, timeout);
                timer.unref?.();
            };
            progress();
            const onStreamError = () => { done({ ...OFFLINE }); req?.destroy(); };
            const onStreamClose = () => { if (stream.readableEnded === false) onStreamError(); };
            try {
                req = http.request({
                    host, port: val(port), method, path, agent: false,
                    headers: { authorization: `Bearer ${tok}`, ...headers },
                }, (res) => {
                    answered = true;
                    progress();
                    const bufs = [];
                    let size = 0;
                    res.on('data', (b) => {
                        progress();
                        size += b.length;
                        if (size > MAX_ANSWER_BYTES) { res.destroy(); return; }
                        bufs.push(b);
                    });
                    res.on('end', () => {
                        let body = {};
                        checkStatus(res.statusCode, method, path);
                        try { body = bufs.length ? JSON.parse(Buffer.concat(bufs).toString('utf8')) : {}; } catch {
                            warnOnce('bad_answer', `the relay answered ${res.statusCode} with something that is not JSON to ${method} ${path.replace(/[0-9a-f]{32}/g, ':id')}.`);
                            return done({ ...OFFLINE });
                        }
                        if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
                        const { status: _ignored, ...rest } = body;
                        done({ status: res.statusCode, ...rest });
                        // An early answer (the body was not all sent): stop writing; this connection is not reused.
                        if (stream && !req.writableFinished) req.destroy();
                    });
                    res.on('error', () => done({ ...OFFLINE }));
                    res.on('close', () => { if (!res.complete) done({ ...OFFLINE }); });
                });
            } catch {
                return done({ ...OFFLINE });
            }
            // After an answer the relay may close the socket while we are still writing: that is not a failure (the
            // response handlers settle it). Before any answer it is: the relay is gone.
            req.on('error', () => { if (!answered) done({ ...OFFLINE }); });
            if (stream) {
                stream.on('error', onStreamError);
                stream.on('close', onStreamClose);
                // The body goes only when the relay asks for it (an older relay, or Node's default, says continue at once).
                req.on('continue', () => {
                    if (settled || answered) return;
                    progress();
                    stream.on('data', progress);   // after pipe() has started the flow; never before continue
                    stream.pipe(req);
                });
                req.flushHeaders();   // nothing is written before continue, so send the headers now
            } else {
                req.end();
            }
            return undefined;
        });
    }

    const enc = encodeURIComponent;
    return {
        relayStatus: () => call('GET', '/relay/status', { timeout: 5000 }),
        relayChunk(uploadId, { offset, sha256 = null, length, stream } = {}) {
            if (!stream || typeof stream.pipe !== 'function') return Promise.resolve({ status: 400, reason: 'no_body' });
            const headers = {
                'content-type': 'application/octet-stream',
                'content-length': String(length),
                'x-offset': String(offset),
            };
            if (sha256) headers['x-chunk-sha256'] = String(sha256);
            headers.expect = '100-continue';
            return call('PUT', `/relay/chunk/${enc(uploadId)}`, { headers, stream });
        },
        relayFinalize: (uploadId) => call('POST', `/relay/finalize/${enc(uploadId)}`),
        relayAbandon: (uploadId) => call('POST', `/relay/abandon/${enc(uploadId)}`, { timeout: 10_000 }),
    };
}

const fallback = createRelayClient({ logger: () => import('../../utils/logger.js').then((m) => m.default) });
export const relayStatus = (...a) => fallback.relayStatus(...a);
export const relayChunk = (...a) => fallback.relayChunk(...a);
export const relayFinalize = (...a) => fallback.relayFinalize(...a);
export const relayAbandon = (...a) => fallback.relayAbandon(...a);

export default { createRelayClient, relayStatus, relayChunk, relayFinalize, relayAbandon };
