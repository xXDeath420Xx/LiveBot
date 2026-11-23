/*
 * Studio Web: the connection to CertiFried (wss://<site>/stream/bot/ws, core/stream-bot/realtime.js), the same protocol as
 * the desktop app's engine-client.js. It says client { app: 'certifried-studio-web', version } in hello, so the server knows
 * it is the browser and gives the desktop app priority (standby, peers frames).
 *
 *   const e = createEngine({ url, getToken, version, capabilities, onAction, WebSocketImpl?, backoff? })
 *   e.start() / e.stop()
 *   e.status    'idle' | 'connecting' | 'connected' | 'reconnecting' | 'auth_failed' | 'revoked' | 'replaced' | 'stopped'
 *   e.desktop   true while the desktop app of the same account is connected (Studio Web then stands by)
 *   e.standby   true while this page waits: for the desktop app, or for a newer Studio Web page (a tab and an OBS dock)
 *   e.request(method, params, timeoutMs) → result      e.sendState(obj)      e.sendEvent(ev)
 *   e.on('status' | 'peers' | 'action' | 'welcome', fn)
 * Each action is answered exactly once; a repeated id (the server retried) gets the same answer without running twice.
 * Close 4401 / 4403 stop (the browser's device token is no longer valid), 4409 stops too (Studio Web was opened in another
 * tab with the same token); anything else reconnects with backoff and jitter.
 */
const CLOSE_STOP = new Map([[4401, 'auth_failed'], [4403, 'revoked'], [4409, 'replaced']]);
export const WEB_APP = 'certifried-studio-web';

export function createEngine({ url, getToken, version = '1.0.0', capabilities = [], onAction, WebSocketImpl = globalThis.WebSocket,
    backoff = { min: 1000, max: 30000 }, setTimer = setTimeout, clearTimer = clearTimeout, random = Math.random } = {}) {
    const listeners = new Map();
    let ws = null;
    let status = 'idle';
    let stopped = true;
    let attempt = 0;
    let retry = null;
    let ping = null;
    let heartbeatMs = 20000;
    let desktop = false;
    let standby = false;
    let features = [];
    let seq = 0;
    let lastState = null;
    const done = new Map();
    const running = new Set();
    const requests = new Map();

    const emit = (n, ...a) => { for (const fn of listeners.get(n) || []) { try { fn(...a); } catch { /* listener */ } } };
    const setStatus = (s, detail = null) => { if (status === s && !detail) return; status = s; emit('status', s, detail); };
    const send = (o) => { if (!ws || ws.readyState !== 1) return false; try { ws.send(JSON.stringify(o)); return true; } catch { return false; } };
    const setPeers = (d, sb = d) => { const b = !!d; const w = !!sb || b; if (b === desktop && w === standby) return; desktop = b; standby = w; emit('peers', desktop, standby); };

    function schedule() {
        if (stopped) return;
        const base = Math.min(backoff.max, backoff.min * 2 ** Math.min(attempt, 6));
        attempt += 1;
        setStatus('reconnecting');
        retry = setTimer(open, Math.round(base * (0.7 + random() * 0.6)));
    }

    function open() {
        retry = null;
        if (stopped) return;
        const token = getToken();
        if (!token) { setStatus('auth_failed'); return; }
        setStatus(attempt ? 'reconnecting' : 'connecting');
        let s;
        try { s = new WebSocketImpl(url); } catch { schedule(); return; }
        ws = s;
        s.onopen = () => send({ type: 'hello', proto: 1, token, client: { app: WEB_APP, version }, capabilities });
        s.onmessage = (ev) => {
            let msg;
            try { msg = JSON.parse(String(ev.data)); } catch { return; }
            onMessage(msg);
        };
        s.onerror = () => {};
        s.onclose = (ev) => {
            if (ws !== s) return;
            ws = null;
            if (ping) { clearTimer(ping); ping = null; }
            for (const [, r] of requests) { clearTimer(r.timer); r.reject(Object.assign(new Error('disconnected'), { code: 'disconnected' })); }
            requests.clear();
            const stopAs = CLOSE_STOP.get(Number(ev?.code));
            if (stopAs) { stopped = true; setPeers(false, false); setStatus(stopAs); return; }
            schedule();
        };
    }

    function onMessage(msg) {
        switch (msg.type) {
            case 'welcome':
                attempt = 0;
                heartbeatMs = Math.max(5000, Number(msg.heartbeatMs) || 20000);
                features = Array.isArray(msg.features) ? msg.features : [];
                lastState = null;
                setPeers(msg.desktop, msg.standby);
                setStatus('connected');
                emit('welcome', msg);
                if (ping) clearTimer(ping);
                {
                    const beat = () => { send({ type: 'ping', t: Date.now() }); ping = setTimer(beat, heartbeatMs); };
                    ping = setTimer(beat, heartbeatMs);
                }
                return;
            case 'peers': setPeers(msg.desktop, msg.standby); return;
            case 'action': handleAction(msg); return;
            case 'response': {
                const r = requests.get(String(msg.id));
                if (!r) return;
                requests.delete(String(msg.id));
                clearTimer(r.timer);
                if (msg.ok) r.resolve(msg.result || {});
                else r.reject(Object.assign(new Error(msg.message || msg.error || 'failed'), { code: msg.error || 'failed' }));
                return;
            }
            case 'automations_changed': case 'sounds_changed': emit(msg.type); return;
            default: return;
        }
    }

    async function handleAction(msg) {
        const id = String(msg.id || '');
        if (!id) return;
        if (done.has(id)) { send(done.get(id)); return; }
        if (running.has(id)) return;
        running.add(id);
        let outcome;
        try { outcome = await onAction({ action: String(msg.action || ''), params: msg.params || {}, runId: msg.runId ?? null }); } catch (e) { outcome = { ok: false, error: String(e?.code || e?.message || 'failed').slice(0, 250) }; }
        running.delete(id);
        const ack = outcome?.ok ? { type: 'ack', id, ok: true, result: outcome.result || {} } : { type: 'ack', id, ok: false, error: String(outcome?.error || 'failed').slice(0, 250) };
        done.set(id, ack);
        if (done.size > 200) done.delete(done.keys().next().value);
        send(ack);
        emit('action', { msg, outcome });
    }

    return {
        start() { if (!stopped) return; stopped = false; attempt = 0; open(); },
        stop() {
            stopped = true;
            if (retry) { clearTimer(retry); retry = null; }
            if (ping) { clearTimer(ping); ping = null; }
            const s = ws; ws = null;
            if (s) { try { s.onclose = null; s.close(1000); } catch { /* gone */ } }
            setPeers(false, false);
            setStatus('stopped');
        },
        request(method, params = {}, timeoutMs = 10000) {
            if (status !== 'connected' || !features.includes('request')) return Promise.reject(Object.assign(new Error('not connected'), { code: 'disconnected' }));
            const id = `r${++seq}`;
            return new Promise((resolve, reject) => {
                const timer = setTimer(() => { requests.delete(id); reject(Object.assign(new Error('no answer'), { code: 'timeout' })); }, timeoutMs);
                requests.set(id, { resolve, reject, timer });
                if (!send({ type: 'request', id, method, params })) { clearTimer(timer); requests.delete(id); reject(Object.assign(new Error('not connected'), { code: 'disconnected' })); }
            });
        },
        sendState(state) {
            if (status !== 'connected' || !features.includes('state')) return false;
            const json = JSON.stringify(state);
            if (json === lastState || json.length > 60 * 1024) return false;
            lastState = json;
            return send({ type: 'state', ...state });
        },
        sendEvent(event) { return status === 'connected' && features.includes('event') && send({ type: 'event', event }); },
        on(n, fn) { if (!listeners.has(n)) listeners.set(n, new Set()); listeners.get(n).add(fn); return () => listeners.get(n)?.delete(fn); },
        get status() { return status; },
        get desktop() { return desktop; },
        get standby() { return standby; },
    };
}

export default { createEngine, WEB_APP };
