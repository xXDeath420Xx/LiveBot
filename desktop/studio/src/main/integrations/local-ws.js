'use strict';
/*
 * A JSON WebSocket to an app on this PC (Studio 0.2.15 integrations). The host is always 127.0.0.1; only the port changes.
 *
 *   createLocalWs({ port, path, headers, WebSocketImpl, timeoutMs, idOf, onMessage, logger, name })
 *     open()                     connects (once at a time) → resolves when open; throws Error .code not_running
 *     request(msg, id, ms)       sends msg and resolves with the reply whose idOf(reply) === id; throws .code timeout
 *     send(msg)                  no reply expected
 *     close()
 *     connected                  boolean
 *   onMessage(msg) gets every message that was not a reply (events).
 *   checkPort(v, dflt) → a port number 1024-65535 or the default
 */
const WebSocketDefault = require('ws');

function fail(code, message) { const e = new Error(message || code); e.code = code; return e; }
function checkPort(v, dflt) { const n = Number(v); return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : dflt; }

function createLocalWs({ port, path = '/', headers = {}, WebSocketImpl = WebSocketDefault, timeoutMs = 3000, idOf = (m) => m?.id, onMessage = () => {}, onClose = () => {}, name = 'app' } = {}) {
    let ws = null;
    let opening = null;
    const pending = new Map();

    function cleanup(sock) {
        if (ws !== sock) return;
        ws = null;
        for (const [, p] of pending) { clearTimeout(p.t); p.reject(fail('not_running', `${name} closed the connection`)); }
        pending.clear();
        try { onClose(); } catch { /* ignore */ }
    }

    function open() {
        if (ws && ws.readyState === 1) return Promise.resolve();
        if (opening) return opening;
        const url = `ws://127.0.0.1:${port}${path}`;
        opening = new Promise((resolve, reject) => {
            let sock;
            try { sock = new WebSocketImpl(url, { headers, handshakeTimeout: timeoutMs, maxPayload: 8 * 1024 * 1024 }); } catch (e) { reject(fail('not_running', e.message)); return; }
            const t = setTimeout(() => { try { sock.terminate?.(); } catch { /* ignore */ } reject(fail('not_running', `${name} did not answer on port ${port}`)); }, timeoutMs);
            sock.on('open', () => { clearTimeout(t); ws = sock; resolve(); });
            sock.on('error', (e) => { clearTimeout(t); reject(fail('not_running', `${name} is not running, or its API is off (${String(e?.code || e?.message || 'refused')})`)); });
            sock.on('close', () => cleanup(sock));
            sock.on('message', (data) => {
                let m;
                try { m = JSON.parse(String(data)); } catch { return; }
                const id = idOf(m);
                if (id != null && pending.has(id)) {
                    const p = pending.get(id);
                    pending.delete(id);
                    clearTimeout(p.t);
                    p.resolve(m);
                    return;
                }
                try { onMessage(m); } catch { /* ignore */ }
            });
        }).finally(() => { opening = null; });
        return opening;
    }

    return {
        open,
        async request(msg, id, ms = timeoutMs) {
            await open();
            return new Promise((resolve, reject) => {
                const t = setTimeout(() => { pending.delete(id); reject(fail('timeout', `${name} did not answer`)); }, ms);
                pending.set(id, { resolve, reject, t });
                try { ws.send(JSON.stringify(msg)); } catch (e) { clearTimeout(t); pending.delete(id); reject(fail('not_running', e.message)); }
            });
        },
        async send(msg) { await open(); ws.send(JSON.stringify(msg)); },
        close() { const s = ws; ws = null; if (s) { try { s.close(); } catch { /* ignore */ } cleanup(s); } },
        get connected() { return !!ws && ws.readyState === 1; },
    };
}

let seq = 0;
const nextId = (prefix = 'cf') => `${prefix}${Date.now().toString(36)}${(seq++).toString(36)}`;
/** Case-insensitive lookup by name, or by id. */
function byName(list, want, nameKey, idKey) {
    const w = String(want ?? '').trim().toLowerCase();
    if (!w) return null;
    return list.find((x) => String(x[idKey] ?? '').toLowerCase() === w) || list.find((x) => String(x[nameKey] ?? '').trim().toLowerCase() === w) || null;
}

module.exports = { createLocalWs, checkPort, fail, nextId, byName };
