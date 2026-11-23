/*
 * Studio Web: a small obs-websocket v5 client for the browser (no library; the protocol is JSON over one WebSocket).
 *
 *   const obs = createObsClient({ WebSocketImpl?, subtle?, timeoutMs? })
 *   await obs.connect({ host, port, password })   Hello (op 0) → Identify (op 1, with the SHA-256 answer when OBS asks for
 *                                                 a password) → Identified (op 2). Only 127.0.0.1: an https page may open
 *                                                 ws:// to loopback only (anything else is mixed content), and a
 *                                                 CSP cannot name an IPv6 literal such as [::1].
 *   obs.connected            requests can be made
 *   obs.status               'off' | 'connecting' | 'connected' | 'auth_failed' | 'unreachable' | 'closed'
 *   await obs.call(type, data)   Request (op 6) → RequestResponse (op 7). A refusal throws an Error whose .code is OBS's
 *                                RequestStatus number (600 = not found, ...); no answer in timeoutMs throws code obs_timeout,
 *                                no connection throws code obs_not_connected (the same codes the desktop app uses).
 *   obs.on(eventType, fn)    OBS events (op 5), e.g. CurrentProgramSceneChanged; '*' gets (type, data) for every event;
 *                            'close' gets ({ code, reason, status })
 *   obs.close()
 *   authString(password, salt, challenge, subtle)   base64(sha256(base64(sha256(password + salt)) + challenge))
 *
 * The password is used only for that answer and is never sent anywhere else. Tested in tests/studio-web-runner.test.js
 * against a fake obs-websocket server.
 */
export const OP = Object.freeze({ Hello: 0, Identify: 1, Identified: 2, Reidentify: 3, Event: 5, Request: 6, RequestResponse: 7 });
/** General, Config, Scenes, Inputs, Transitions, Filters, Outputs, SceneItems, MediaInputs, Vendors, Ui (All without the high-volume ones). */
export const EVENTS_ALL = 0x7ff;
export const LOOPBACK = Object.freeze(['127.0.0.1']);

const enc = new TextEncoder();
function b64(bytes) {
    let s = '';
    const a = new Uint8Array(bytes);
    for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
    return btoa(s);
}

export async function authString(password, salt, challenge, subtle = globalThis.crypto?.subtle) {
    if (!subtle) throw Object.assign(new Error('This browser cannot answer the OBS password check (no Web Crypto)'), { code: 'no_crypto' });
    const secret = b64(await subtle.digest('SHA-256', enc.encode(String(password) + String(salt))));
    return b64(await subtle.digest('SHA-256', enc.encode(secret + String(challenge))));
}

function fail(code, message) { const e = new Error(message || String(code)); e.code = code; return e; }

/** host + port → the ws:// address, or throws bad_host (only loopback) / bad_port. */
export function obsUrl(host, port) {
    const h = String(host ?? '').trim().toLowerCase() || '127.0.0.1';
    if (!LOOPBACK.includes(h)) throw fail('bad_host', 'Studio Web can only reach OBS on this PC: use 127.0.0.1');
    const p = port === '' || port == null ? 4455 : Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw fail('bad_port', 'The port is a number from 1 to 65535 (OBS uses 4455)');
    return `ws://${h}:${p}`;
}

export function createObsClient({ WebSocketImpl = globalThis.WebSocket, subtle = globalThis.crypto?.subtle, timeoutMs = 10_000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    let ws = null;
    let status = 'off';
    let seq = 0;
    let version = null;
    const pending = new Map();
    const listeners = new Map();

    const emit = (name, ...args) => { for (const fn of listeners.get(name) || []) { try { fn(...args); } catch { /* a listener's own problem */ } } };
    function failAll(code, message) {
        for (const [id, p] of pending) { clearTimer(p.timer); p.reject(fail(code, message)); pending.delete(id); }
    }

    function connect({ host = '127.0.0.1', port = 4455, password = '' } = {}) {
        const url = obsUrl(host, port);
        close();
        status = 'connecting';
        return new Promise((resolve, reject) => {
            let settled = false;
            const done = (err) => { if (settled) return; settled = true; if (err) reject(err); else resolve({ version }); };
            let sock;
            try { sock = new WebSocketImpl(url); } catch (e) { status = 'unreachable'; done(fail('unreachable', e?.message || 'OBS could not be reached')); return; }
            ws = sock;
            sock.onmessage = async (ev) => {
                let msg;
                try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data)); } catch { return; }
                const d = msg?.d || {};
                if (msg.op === OP.Hello) {
                    const identify = { rpcVersion: 1, eventSubscriptions: EVENTS_ALL };
                    try {
                        if (d.authentication) {
                            if (!password) { status = 'auth_failed'; done(fail('auth_failed', 'OBS asks for a password: enter the one in OBS, Tools, WebSocket Server Settings')); sock.close(); return; }
                            identify.authentication = await authString(password, d.authentication.salt, d.authentication.challenge, subtle);
                        }
                    } catch (e) { done(e); sock.close(); return; }
                    version = d.obsWebSocketVersion || null;
                    sock.send(JSON.stringify({ op: OP.Identify, d: identify }));
                } else if (msg.op === OP.Identified) {
                    status = 'connected';
                    done(null);
                    emit('open', { version });
                } else if (msg.op === OP.RequestResponse) {
                    const p = pending.get(d.requestId);
                    if (!p) return;
                    pending.delete(d.requestId);
                    clearTimer(p.timer);
                    if (d.requestStatus?.result) p.resolve(d.responseData || {});
                    else p.reject(fail(Number(d.requestStatus?.code) || 'obs_error', d.requestStatus?.comment || `OBS refused ${d.requestType}`));
                } else if (msg.op === OP.Event) {
                    emit(d.eventType, d.eventData || {});
                    emit('*', d.eventType, d.eventData || {});
                }
            };
            sock.onerror = () => { /* onclose follows */ };
            sock.onclose = (ev) => {
                if (ws !== sock) return;
                ws = null;
                const code = Number(ev?.code) || 1006;
                // 4009 AuthenticationFailed, 4010 UnsupportedRpcVersion (obs-websocket WebSocketCloseCode)
                status = code === 4009 ? 'auth_failed' : status === 'connected' ? 'closed' : 'unreachable';
                failAll('obs_not_connected', 'OBS is not connected');
                done(fail(status, status === 'auth_failed' ? 'OBS did not accept the password' : 'OBS could not be reached. Is OBS open, with Tools, WebSocket Server Settings, Enable WebSocket server on?'));
                emit('close', { code, reason: String(ev?.reason || ''), status });
            };
        });
    }

    function call(requestType, requestData) {
        if (!ws || status !== 'connected') return Promise.reject(fail('obs_not_connected', 'OBS is not connected'));
        const requestId = `w${++seq}`;
        return new Promise((resolve, reject) => {
            const timer = setTimer(() => { pending.delete(requestId); reject(fail('obs_timeout', `OBS did not answer ${requestType}`)); }, timeoutMs);
            pending.set(requestId, { resolve, reject, timer });
            try { ws.send(JSON.stringify({ op: OP.Request, d: { requestType, requestId, ...(requestData ? { requestData } : {}) } })); } catch (e) {
                clearTimer(timer); pending.delete(requestId); reject(fail('obs_not_connected', e?.message || 'OBS is not connected'));
            }
        });
    }

    function close() {
        const s = ws;
        ws = null;
        failAll('obs_not_connected', 'OBS is not connected');
        if (s) { try { s.onclose = null; s.close(1000); } catch { /* already gone */ } }
        if (status !== 'auth_failed') status = 'off';
    }

    return {
        connect, call, close,
        on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); return () => listeners.get(name)?.delete(fn); },
        get connected() { return status === 'connected' && !!ws; },
        get status() { return status; },
        get version() { return version; },
    };
}

export default { createObsClient, authString, obsUrl, OP, EVENTS_ALL };
