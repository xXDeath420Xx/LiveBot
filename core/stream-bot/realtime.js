/*
 * Stream bot: the realtime channel for CertiFried Studio and overlays (design §2.4).
 *
 *   createHub({ store, logger?, now?, heartbeatMs?, helloTimeoutMs?, ackTimeoutMs?, maxAttempts?, WebSocketServer? })
 *   hub.attach(httpServer, path)          WebSocket upgrades on `path` only (default /stream/bot/ws)
 *   hub.dispatch({ profileId, runId, target, capability, actionType, params, queueSeconds })
 *                                         → { id, status: 'sent' | 'queued' | 'none', devices }
 *   hub.publishEvent(profileId, event)    to sockets that subscribed to 'events'
 *   hub.connected(profileId)              devices online now
 *   hub.disconnectDevice(deviceId, code)  revoke: close at once (4403)
 *   hub.onAck(id, fn) → off()             fn({ id, status, result, error }) once, when the dispatch gets its final answer:
 *                                         'acked', 'failed' (the device said so, or no answer after maxAttempts) or
 *                                         'expired' (here or in the sweep); called after that status is written
 *   hub.sweep()                           heartbeat and hello timeouts, expired queue rows (every 5 s once attached)
 *   hub.use({ onState, onEvent, onRequest, onConnect })  Phase 2 handlers for CertiFried Studio (core/stream-bot/studio.js);
 *                                         onConnect(conn) runs after each welcome (the "CertiFried Studio connected" event);
 *                                         onDisconnect(conn, closeCode) when a device's connection ends (core/web-push/studio-hook.js)
 *   hub.close()
 *
 * Protocol (JSON text frames, proto 1):
 *   → hello { proto, token, client: { app, version }, capabilities[] }      within helloTimeoutMs
 *   ← welcome { proto, deviceId, kind, heartbeatMs, serverTime }
 *   → ping { t }  ← pong { t }                                               every heartbeatMs
 *   ← action { id, action, params, runId, attempt, expiresAt }
 *   → ack { id, ok, result?, error? }
 *   → subscribe { topics: ['events'] }   ← event { event }
 *   ← error { code, message }
 * Phase 2 (additive; a client uses these only when welcome.features lists them):
 *   ← welcome { ..., features: ['state', 'event', 'request'] }
 *   → state { obs: { connected, version, studioMode, currentScene, scenes[], sources{}, inputs[], filters{} }, sounds[] }   ← state_ok
 *   → event { event: { type: 'obs.*', metadata, occurredAt } }   (error frame, not a close, for an unknown type or too many)
 *   → request { id, method, params }   ← response { id, ok, result? | error?, message? }
 *   ← sounds_changed {}   the dashboard sound library changed: ask sounds.list again
 * Close codes: 4400 bad message, 4401 bad token, 4403 revoked, 4408 hello/heartbeat timeout,
 * 4409 replaced by a newer connection with the same token, 4429 too many messages (more than 70 in 10 s; was 50 until Studio
 * 0.2.14, whose heart-rate readings add up to 10 requests in 10 s).
 *
 * Dispatch: one connected device of the target kind with the capability (newest connection first); no ack in
 * ackTimeoutMs → resent (another device of that kind when there is one) up to maxAttempts, then failed. No
 * device → queued until expiresAt and delivered in order at the next hello, else expired.
 *
 * Studio Web (2026-11-21, /studio/web, dashboard/public/js/studio-web): a browser page that connects as a 'studio' device
 * with client { app: 'certifried-studio-web' }. The desktop app always comes first: while a desktop Studio of the same
 * profile is connected, the web connection is on standby. With several Studio Web pages (a browser tab and an OBS dock),
 * only the newest one works; the others are on standby too (they may still send heart rate, which only a tab can read). A standby web connection gets no actions (devicesFor), is left
 * out of hub.connected() (so every "the profile's Studio" lookup finds the desktop app), sends no state or OBS events
 * (dropped, state_ok { standby: true }), may only make the read requests in WEB_STANDBY_REQUESTS, and gets no queued
 * actions at hello. Web connections are told when that changes: ← peers { desktop: bool } (also welcome.desktop).
 *   isWebClient(conn)                     the connection announced certifried-studio-web
 *   hub.desktopOnline(profileId)          a desktop Studio of that profile is connected
 * peers { desktop, standby }: standby true while this page waits (for the desktop app, or for a newer Studio Web page).
 *   hub.connected(profileId, { includeStandby: true })  also lists standby web connections (the Devices page)
 *
 * Tested in tests/stream-bot-realtime.test.js (throwaway tables, a real ws server on 127.0.0.1) and
 * tests/studio-web-hub.test.js (Studio Web next to the desktop app, fake sockets).
 */
import crypto from 'node:crypto';
import { WebSocketServer as DefaultWSS } from 'ws';
import { hashSecret, isTokenShape } from './pairing.js';

export const PROTO = 1;
export const CLOSE = Object.freeze({ bad: 4400, auth: 4401, revoked: 4403, timeout: 4408, replaced: 4409, rate: 4429 });
export const WS_PATH = '/stream/bot/ws';
const MAX_PAYLOAD = 64 * 1024;
const MAX_SOCKETS_PER_PROFILE = 20;
const MAX_SOCKETS = 2000;
/** Capability names kept per device (wave 4: was 20, which Studio 0.2.15's 18 nearly filled). */
export const MAX_CAPABILITIES = 48;
/** Studio Web's client name in hello (dashboard/public/js/studio-web/engine.js). */
export const WEB_CLIENT_APP = 'certifried-studio-web';
/** What a standby Studio Web may still ask while the desktop app is connected: reads only. */
export const WEB_STANDBY_REQUESTS = Object.freeze(new Set(['overlays.list', 'automations.list', 'sounds.list']));
/** ... and while only a newer Studio Web page is (no desktop app): also heart rate (Bluetooth works in a tab, not in a dock). */
export const WEB_SECOND_REQUESTS = Object.freeze(new Set([...WEB_STANDBY_REQUESTS, 'heart.rate', 'heart.link']));
/** Whether a connection (or a hub.connected() entry) is Studio Web rather than the desktop app. */
export function isWebClient(conn) {
    const c = String(conn?.client || '');
    return c === WEB_CLIENT_APP || c.startsWith(`${WEB_CLIENT_APP} `);
}

export function createHub({
    store, logger = null, now = () => Date.now(), heartbeatMs = 20_000, helloTimeoutMs = 10_000, ackTimeoutMs = 10_000,
    maxAttempts = 3, rate = { count: 70, windowMs: 10_000 }, WebSocketServer = DefaultWSS, sweepMs = 5_000,
} = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotWS] ${msg}`, meta); } catch { /* ignore */ } };
    const sockets = new Set();             // every open socket (conn objects)
    const byDevice = new Map();            // deviceId -> conn
    const pending = new Map();             // dispatch id -> { timer, deviceId, record }
    let wss = null;
    let sweeper = null;
    let handlers = {};             // Phase 2: { onState, onEvent, onRequest }
    const ackWatchers = new Map();         // dispatch id -> Set(fn): hub.onAck (H-758)

    /** Tell onAck watchers the final answer (after it is written, so a reader of the row sees the same). */
    function settled(id, answer) {
        const set = ackWatchers.get(id);
        if (!set) return;
        ackWatchers.delete(id);
        for (const fn of set) { try { fn({ id, ...answer }); } catch (e) { log('warn', 'ack watcher failed', { error: e?.message }); } }
    }
    const features = () => [handlers.onState && 'state', handlers.onEvent && 'event', handlers.onRequest && 'request'].filter(Boolean);
    const REQ_ID = /^[A-Za-z0-9_-]{1,40}$/;

    const send = (conn, msg) => {
        try { if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(msg)); return true; } catch { return false; }
    };
    const shut = (conn, code, reason = '') => {
        try { conn.ws.close(code, reason.slice(0, 100)); } catch { /* already closing */ }
        setTimeout(() => { try { conn.ws.terminate(); } catch { /* gone */ } }, 2000).unref?.();
    };

    /** A desktop Studio (not Studio Web) of this profile is connected. */
    function desktopOnline(profileId) {
        for (const c of byDevice.values()) if (c.profileId === profileId && c.kind === 'studio' && !isWebClient(c)) return true;
        return false;
    }
    /** Studio Web waits while the desktop app of the same profile is connected. */
    const isWeb = (c) => c.kind === 'studio' && isWebClient(c);
    /** Another Studio Web page of the same profile connected after this one (it does the work). */
    function newerWeb(c) {
        for (const o of byDevice.values()) {
            if (o === c || o.profileId !== c.profileId || !isWeb(o)) continue;
            if (o.connectedAt > c.connectedAt || (o.connectedAt === c.connectedAt && o.deviceId > c.deviceId)) return true;
        }
        return false;
    }
    const standby = (c) => isWeb(c) && (desktopOnline(c.profileId) || newerWeb(c));

    function devicesFor(profileId, target, capability) {
        return [...byDevice.values()]
            .filter((c) => c.profileId === profileId && c.kind === target && (!capability || !c.capabilities.length || c.capabilities.includes(capability)) && !standby(c))
            .sort((a, b) => b.connectedAt - a.connectedAt);
    }

    /** Tell the profile's Studio Web connections whether the desktop app is connected (it takes over at once). */
    function notifyPeers(profileId) {
        const desktop = desktopOnline(profileId);
        for (const c of byDevice.values()) if (c.profileId === profileId && isWeb(c)) send(c, { type: 'peers', desktop, standby: standby(c) });
    }

    async function sendDispatch(record, conn, attempt) {
        const msg = { type: 'action', id: record.id, action: record.actionType, params: record.params || {}, runId: record.runId ?? null, attempt,
            expiresAt: new Date(record.expiresAt).getTime() };
        if (conn.ws.readyState !== 1) return false;
        // Pending and 'sent' first, then the frame: a fast ack must find the record, and its 'acked' write must
        // come after the 'sent' write, never before it.
        record.attempts = attempt;
        const prev = pending.get(record.id);
        if (prev?.timer) clearTimeout(prev.timer);
        const timer = setTimeout(() => onAckTimeout(record.id), ackTimeoutMs);
        timer.unref?.();
        pending.set(record.id, { timer, deviceId: conn.deviceId, record, tried: new Set([...(prev?.tried || []), conn.deviceId]) });
        await store.updateDispatch(record.id, { status: 'sent', attempts: attempt, deviceId: conn.deviceId, sentAt: new Date(now()) }).catch((e) => log('warn', 'dispatch update failed', { error: e.message }));
        if (!send(conn, msg)) {
            // The socket went away between the check and the send: back to the queue.
            clearTimeout(timer);
            pending.delete(record.id);
            await store.updateDispatch(record.id, { status: 'queued', deviceId: null }).catch(() => {});
            return false;
        }
        return true;
    }

    async function onAckTimeout(id) {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        clearTimeout(p.timer);
        const rec = p.record;
        if (new Date(rec.expiresAt).getTime() <= now()) {
            await store.updateDispatch(id, { status: 'expired', error: 'no answer before it expired' }).catch(() => {});
            settled(id, { status: 'expired', result: null, error: 'no answer before it expired' });
            return;
        }
        if ((rec.attempts || 1) >= maxAttempts) {
            const error = `no answer after ${rec.attempts} tries`;
            await store.updateDispatch(id, { status: 'failed', error }).catch(() => {});
            settled(id, { status: 'failed', result: null, error });
            return;
        }
        const devices = devicesFor(rec.profileId, rec.target, rec.capability);
        const next = devices.find((d) => !p.tried.has(d.deviceId)) || devices[0];
        if (next) {
            pending.set(id, { ...p, timer: null });   // keep the tried set for sendDispatch
            const ok = await sendDispatch(rec, next, (rec.attempts || 1) + 1);
            if (ok) return;
            pending.delete(id);
        }
        await store.updateDispatch(id, { status: 'queued', deviceId: null }).catch(() => {});
    }

    async function flushQueue(conn) {
        if (standby(conn)) return;   // the desktop app is connected and took the queue
        let rows = [];
        try { rows = await store.queuedDispatches(conn.profileId, conn.kind, new Date(now())); } catch (e) { log('warn', 'queue read failed', { error: e.message }); return; }
        for (const r of rows) {
            if (r.capability && conn.capabilities.length && !conn.capabilities.includes(r.capability)) continue;
            if (pending.has(r.id)) continue;
            await sendDispatch({ ...r, expiresAt: r.expiresAt }, conn, (r.attempts || 0) + 1);
        }
    }

    async function onHello(conn, msg) {
        if (msg.proto != null && Number(msg.proto) !== PROTO) { send(conn, { type: 'error', code: 'proto', message: `protocol ${PROTO} only` }); return shut(conn, CLOSE.bad, 'protocol'); }
        if (!isTokenShape(msg.token)) { send(conn, { type: 'error', code: 'auth_failed', message: 'Unknown or revoked token' }); return shut(conn, CLOSE.auth, 'auth'); }
        let device;
        try { device = await store.deviceByTokenHash(hashSecret(msg.token)); } catch (e) {
            log('error', 'device lookup failed', { error: e.message });
            send(conn, { type: 'error', code: 'server', message: 'Try again shortly' });
            return shut(conn, 1011, 'server');
        }
        if (!device) { send(conn, { type: 'error', code: 'auth_failed', message: 'Unknown or revoked token' }); return shut(conn, CLOSE.auth, 'auth'); }
        const sameProfile = [...byDevice.values()].filter((c) => c.profileId === device.profileId);
        if (sameProfile.length >= MAX_SOCKETS_PER_PROFILE && !byDevice.has(device.id)) { send(conn, { type: 'error', code: 'too_many', message: 'Too many devices connected' }); return shut(conn, CLOSE.rate, 'too many'); }
        const old = byDevice.get(device.id);
        if (old && old !== conn) { send(old, { type: 'error', code: 'replaced', message: 'Connected again from somewhere else' }); shut(old, CLOSE.replaced, 'replaced'); }
        const caps = (Array.isArray(msg.capabilities) ? msg.capabilities : []).map((c) => String(c).toLowerCase()).filter((c) => /^[a-z0-9_.-]{1,20}$/.test(c)).slice(0, MAX_CAPABILITIES);
        const client = msg.client && typeof msg.client === 'object' ? `${String(msg.client.app || '').slice(0, 40)} ${String(msg.client.version || '').slice(0, 20)}`.trim() : null;
        Object.assign(conn, { authed: true, deviceId: device.id, profileId: device.profileId, kind: device.kind, name: device.name, capabilities: caps, connectedAt: now(), client });
        byDevice.set(device.id, conn);
        store.touchDevice(device.id, { clientInfo: client, capabilities: caps }).catch(() => {});
        const feats = features();
        const web = device.kind === 'studio' && isWebClient(conn);
        send(conn, { type: 'welcome', proto: PROTO, deviceId: device.id, kind: device.kind, heartbeatMs, serverTime: now(), ...(feats.length ? { features: feats } : {}),
            ...(web ? { desktop: desktopOnline(device.profileId), standby: standby(conn) } : {}) });
        log('info', 'device connected', { deviceId: device.id, profileId: device.profileId, kind: device.kind, ...(web ? { web: true } : {}) });
        if (device.kind === 'studio') notifyPeers(device.profileId);
        if (handlers.onConnect && !standby(conn)) Promise.resolve().then(() => handlers.onConnect(conn)).catch((e) => log('warn', 'connect hook failed', { error: e?.message }));
        await flushQueue(conn);
    }

    async function onAck(conn, msg) {
        const id = String(msg.id || '');
        const p = pending.get(id);
        if (!p || p.deviceId !== conn.deviceId) return;
        clearTimeout(p.timer);
        pending.delete(id);
        const fields = msg.ok
            ? { status: 'acked', ackedAt: new Date(now()), result: msg.result && typeof msg.result === 'object' ? msg.result : null, error: null }
            : { status: 'failed', ackedAt: new Date(now()), error: String(msg.error || 'the device reported a failure').slice(0, 255) };
        await store.updateDispatch(id, fields).catch((e) => log('warn', 'ack update failed', { error: e.message }));
        settled(id, { status: fields.status, result: fields.result ?? null, error: fields.error ?? null });
    }

    function onMessage(conn, data, isBinary) {
        conn.lastSeen = now();
        conn.times = conn.times.filter((t) => conn.lastSeen - t < rate.windowMs);
        conn.times.push(conn.lastSeen);
        if (conn.times.length > rate.count) { send(conn, { type: 'error', code: 'rate', message: 'Too many messages' }); return shut(conn, CLOSE.rate, 'rate'); }
        let msg;
        try { msg = isBinary ? null : JSON.parse(String(data)); } catch { msg = null; }
        if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') { send(conn, { type: 'error', code: 'bad_message', message: 'Send JSON with a type' }); return shut(conn, CLOSE.bad, 'bad message'); }
        if (!conn.authed) {
            if (msg.type !== 'hello') { send(conn, { type: 'error', code: 'hello_first', message: 'Send hello first' }); return shut(conn, CLOSE.auth, 'hello first'); }
            if (conn.helloStarted) return;
            conn.helloStarted = true;
            return onHello(conn, msg).catch((e) => log('error', 'hello failed', { error: e.message }));
        }
        switch (msg.type) {
            case 'ping': return send(conn, { type: 'pong', t: msg.t ?? now() });
            case 'ack': return onAck(conn, msg).catch(() => {});
            case 'subscribe':
                for (const t of Array.isArray(msg.topics) ? msg.topics : []) if (t === 'events') conn.subs.add('events');
                return send(conn, { type: 'subscribed', topics: [...conn.subs] });
            case 'hello': return undefined;   // already authenticated
            case 'state':
                if (!handlers.onState) break;
                if (standby(conn)) { send(conn, { type: 'state_ok', standby: true }); return undefined; }   // the desktop app's report counts
                try {
                    if (handlers.onState(conn, msg)) send(conn, { type: 'state_ok' });
                    else send(conn, { type: 'error', code: 'bad_state', message: 'State must be an object' });
                } catch (e) { log('warn', 'state failed', { error: e.message }); }
                return undefined;
            case 'event':
                if (!handlers.onEvent) break;
                if (standby(conn)) return undefined;   // the desktop app sends the same OBS events; never twice
                Promise.resolve(handlers.onEvent(conn, msg.event)).then((r) => {
                    if (r === 'unknown') send(conn, { type: 'error', code: 'unknown_event', message: 'Unknown event type' });
                    else if (r === 'rate') send(conn, { type: 'error', code: 'event_rate', message: 'Too many events; some were dropped' });
                }).catch((e) => log('warn', 'event failed', { error: e.message }));
                return undefined;
            case 'request': {
                if (!handlers.onRequest) break;
                const id = String(msg.id ?? '');
                if (!REQ_ID.test(id)) { send(conn, { type: 'error', code: 'bad_request', message: 'A request needs an id of 1 to 40 letters, numbers, _ or -' }); return undefined; }
                const method = String(msg.method ?? '').slice(0, 40);
                if (standby(conn) && !(desktopOnline(conn.profileId) ? WEB_STANDBY_REQUESTS : WEB_SECOND_REQUESTS).has(method)) {
                    const desk = desktopOnline(conn.profileId);
                    send(conn, { type: 'response', id, ok: false, error: desk ? 'desktop_active' : 'web_active',
                        message: desk ? 'CertiFried Studio (the desktop app) is connected, so it does this; Studio Web is standing by' : 'Studio Web is open in a newer tab or OBS dock, which does this' });
                    return undefined;
                }
                Promise.resolve().then(() => handlers.onRequest(conn, method, msg.params && typeof msg.params === 'object' ? msg.params : {}))
                    .then((result) => send(conn, { type: 'response', id, ok: true, result: result ?? {} }))
                    .catch((e) => {
                        if (!e?.code) log('warn', 'request failed', { method, error: e?.message });
                        send(conn, { type: 'response', id, ok: false, error: e?.code || 'server', message: e?.code ? String(e.message || '').slice(0, 200) : 'Try again shortly' });
                    });
                return undefined;
            }
            default: break;
        }
        send(conn, { type: 'error', code: 'unknown_type', message: `Unknown type ${String(msg.type).slice(0, 30)}` });
        return shut(conn, CLOSE.bad, 'unknown type');
    }

    function onClose(conn, code = null) {
        sockets.delete(conn);
        if (conn.deviceId && byDevice.get(conn.deviceId) === conn) {
            byDevice.delete(conn.deviceId);
            // Actions waiting on this device: retry elsewhere (or queue) now rather than after the timeout.
            for (const [id, p] of pending) if (p.deviceId === conn.deviceId) { clearTimeout(p.timer); onAckTimeout(id).catch(() => {}); }
            store.touchDevice(conn.deviceId, {}).catch(() => {});
            log('info', 'device disconnected', { deviceId: conn.deviceId });
            if (conn.kind === 'studio') notifyPeers(conn.profileId);   // a Studio Web page takes over again
            if (handlers.onDisconnect) Promise.resolve().then(() => handlers.onDisconnect(conn, code)).catch(() => {});   // Web Push: Studio lost (core/web-push/studio-hook.js)
        }
    }

    function handleConnection(ws) {
        if (sockets.size >= MAX_SOCKETS) {
            // Overlays and Studio say who they are at once. Whoever has waited longest without doing so makes room.
            const silent = [...sockets].find((c) => !c.authed);
            if (!silent) { try { ws.close(1013, 'busy'); } catch { /* ignore */ } return; }
            sockets.delete(silent);
            shut(silent, CLOSE.timeout, 'busy');
        }
        const conn = { ws, authed: false, connectedAt: now(), lastSeen: now(), times: [], subs: new Set(), capabilities: [] };
        sockets.add(conn);
        ws.on('message', (data, isBinary) => onMessage(conn, data, isBinary));
        ws.on('close', (code) => onClose(conn, code));
        ws.on('error', () => { /* close follows */ });
    }

    async function sweep() {
        const t = now();
        for (const conn of sockets) {
            if (!conn.authed && t - conn.connectedAt > helloTimeoutMs) { send(conn, { type: 'error', code: 'hello_timeout', message: 'No hello' }); shut(conn, CLOSE.timeout, 'hello timeout'); }
            else if (conn.authed && t - conn.lastSeen > heartbeatMs * 2.5) { send(conn, { type: 'error', code: 'heartbeat_timeout', message: 'No ping' }); shut(conn, CLOSE.timeout, 'heartbeat timeout'); }
        }
        try { await store.expireDispatches(new Date(t)); } catch (e) { log('warn', 'expire failed', { error: e.message }); }
        // Watched dispatches waiting in the queue (not with a device) may have just expired there.
        for (const id of [...ackWatchers.keys()]) {
            if (pending.has(id)) continue;
            const row = await store.getDispatch(id).catch(() => null);
            if (row && ['acked', 'failed', 'expired'].includes(row.status)) settled(id, { status: row.status, result: row.result ?? null, error: row.error ?? null });
        }
    }

    // Queued actions are delivered ORDER BY created_at, id, and created_at has millisecond precision, so two actions queued in
    // the same millisecond would be ordered by their random ids: wrong half the time. The first 12 hex digits are a strictly
    // increasing millisecond counter (never repeats inside this process), the last 12 are random; same shape as before.
    let lastIdMs = 0;
    const newId = () => {
        lastIdMs = Math.max(Date.now(), lastIdMs + 1);
        return `d_${lastIdMs.toString(16).padStart(12, '0')}${crypto.randomBytes(6).toString('hex')}`;
    };

    return {
        attach(server, path = WS_PATH) {
            if (wss) return wss;
            wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
            wss.on('connection', (ws) => handleConnection(ws));
            server.on('upgrade', (req, socket, head) => {
                let pathname = '';
                try { pathname = new URL(req.url || '/', 'http://x').pathname; } catch { return; }
                if (pathname !== path) return;
                wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
            });
            sweeper = setInterval(() => sweep().catch(() => {}), sweepMs);
            sweeper.unref?.();
            return wss;
        },
        handleConnection,

        async dispatch({ profileId, runId = null, target, capability = null, actionType, params = {}, queueSeconds = 120 }) {
            const id = newId();
            const ttl = Math.max(0, Number(queueSeconds) || 0) * 1000;
            const record = { id, profileId, runId, target, capability, actionType, params, expiresAt: new Date(now() + Math.max(ttl, ackTimeoutMs * maxAttempts)), attempts: 0 };
            const devices = devicesFor(profileId, target, capability);
            if (!devices.length && ttl === 0) {
                await store.insertDispatch({ ...record, status: 'expired' });
                return { id, status: 'none', devices: 0 };
            }
            if (!devices.length) record.expiresAt = new Date(now() + ttl);
            await store.insertDispatch({ ...record, status: 'queued' });
            if (devices.length && await sendDispatch(record, devices[0], 1)) return { id, status: 'sent', devices: 1 };
            return { id, status: 'queued', devices: 0 };
        },

        /** Send a frame to every connected device of one kind in a profile (Phase 2: sounds_changed). Returns how many. */
        notify(profileId, kind, msg) {
            let n = 0;
            for (const c of byDevice.values()) if (c.profileId === profileId && c.kind === kind && send(c, msg)) n++;
            return n;
        },
        publishEvent(profileId, event) {
            for (const c of byDevice.values()) if (c.profileId === profileId && c.subs.has('events')) send(c, { type: 'event', event });
        },
        /** Devices online now. A standby Studio Web (the desktop app is connected) is left out unless includeStandby. */
        connected(profileId, { includeStandby = false } = {}) {
            return [...byDevice.values()].filter((c) => c.profileId === profileId && (includeStandby || !standby(c)))
                .map((c) => ({ deviceId: c.deviceId, kind: c.kind, name: c.name, capabilities: c.capabilities, connectedAt: new Date(c.connectedAt),
                    client: c.client || null, state: c.state || null, ...(c.kind === 'studio' && isWebClient(c) ? { web: true, standby: standby(c) } : {}) }));
        },
        desktopOnline,
        /** Phase 2: handlers for Studio's state, event and request frames (each optional; welcome lists those set). */
        use(h = {}) { handlers = { ...handlers, ...h }; return this; },
        /** Wave C: the handler in place now (a module that adds Studio requests chains to it). */
        handler(name) { return typeof handlers[name] === 'function' ? handlers[name] : null; },
        hasDevice(profileId, target, capability = null) { return devicesFor(profileId, target, capability).length > 0; },
        /** H-758: call fn once with the dispatch's final answer (see the header). Returns off() to stop waiting. */
        onAck(id, fn) {
            const key = String(id || '');
            if (!key || typeof fn !== 'function') return () => {};
            if (!ackWatchers.has(key)) ackWatchers.set(key, new Set());
            ackWatchers.get(key).add(fn);
            return () => {
                const set = ackWatchers.get(key);
                if (!set) return;
                set.delete(fn);
                if (!set.size) ackWatchers.delete(key);
            };
        },
        disconnectDevice(deviceId, code = CLOSE.revoked) {
            const c = byDevice.get(Number(deviceId));
            if (!c) return false;
            send(c, { type: 'error', code: 'revoked', message: 'This device was removed on the dashboard' });
            shut(c, code, 'revoked');
            return true;
        },
        sweep,
        close() {
            if (sweeper) clearInterval(sweeper);
            for (const p of pending.values()) clearTimeout(p.timer);
            pending.clear();
            ackWatchers.clear();
            for (const c of sockets) { try { c.ws.terminate(); } catch { /* ignore */ } }
            sockets.clear();
            byDevice.clear();
            try { wss?.close(); } catch { /* ignore */ }
        },
        _state: { sockets, byDevice, pending, ackWatchers },
    };
}

export default { createHub, PROTO, CLOSE, WS_PATH, isWebClient, WEB_CLIENT_APP, WEB_STANDBY_REQUESTS, WEB_SECOND_REQUESTS };
