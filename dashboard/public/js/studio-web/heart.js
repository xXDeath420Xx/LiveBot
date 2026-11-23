/*
 * Studio Web: heart rate from a Bluetooth LE watch or strap with Web Bluetooth (Chrome and Edge in a normal tab; not Firefox,
 * not Safari, not inside an OBS dock). Sends the same 'heart.rate' and 'heart.link' requests as the desktop app
 * (core/stream-bot/heart/service.js), with the desktop app's 0.2.20 timing:
 *
 *   - a pause is normal for a watch: the link is held. From the last reading, at resubscribeMs (20 s) notifications are
 *     switched on again once on the held link; only at lostMs (60 s) is the link given up and reconnected.
 *   - a real disconnect (gattserverdisconnected) reconnects after 1 s, then 2, 3 and 5 s steps (5 s from then on).
 *   - Reconnect (the panel button) keeps the chosen watch, cancels the waiting retry and connects now.
 *   - sender: at most one reading a second, the same BPM again only every 3 s; nothing is repeated during a pause.
 *   - link state to CertiFried: 'live' while connected (a pause included), 'reconnecting' while connecting / waiting /
 *     reconnecting, 'off' when stopped or failed; sent once per change.
 *
 *   parseHeartRate(DataView | Uint8Array) → { bpm, contactSupported, contact, rr[] } | null   (GATT 0x2A37, as the app)
 *   usable(r)   worn (when the device reports skin contact) and 25 to 250 BPM
 *   createHeartLink({ bluetooth, now, setTimer, clearTimer, onReading, onState, timing })
 *     .supported         navigator.bluetooth exists
 *     .pick()            the browser's device chooser (needs a click) → connects
 *     .reconnect() / .stop()      .status() → { state, name, bpm, lastAt, battery, error }
 *   createSender({ send, now, setTimer, clearTimer, minMs, keepMs })   .push(reading)  .close()
 *   linkState(state) → 'live' | 'reconnecting' | 'off'
 * Tested in tests/studio-web-heart.test.js with a fake Bluetooth device.
 */
export const HEART_TIMING = Object.freeze({ resubscribeMs: 20_000, lostMs: 60_000, firstRetryMs: 1000, steps: [1000, 2000, 3000, 5000] });
export const BPM_RANGE = [25, 250];

export function parseHeartRate(input) {
    let b;
    if (input instanceof DataView) b = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    else if (input instanceof Uint8Array) b = input;
    else if (Array.isArray(input)) b = Uint8Array.from(input);
    else return null;
    if (b.length < 2) return null;
    const flags = b[0];
    const sixteen = (flags & 0x01) !== 0;
    if (sixteen && b.length < 3) return null;
    const bpm = sixteen ? b[1] | (b[2] << 8) : b[1];
    let i = sixteen ? 3 : 2;
    const contactSupported = (flags & 0x04) !== 0;
    const contact = contactSupported ? (flags & 0x02) !== 0 : null;
    if (flags & 0x08) { if (b.length < i + 2) return null; i += 2; }
    const rr = [];
    if (flags & 0x10) for (; i + 1 < b.length; i += 2) rr.push(Math.round(((b[i] | (b[i + 1] << 8)) * 1000) / 1024));
    return { bpm, contactSupported, contact, rr };
}

export function usable(r) {
    if (!r) return false;
    if (r.contactSupported && !r.contact) return false;
    return Number.isInteger(r.bpm) && r.bpm >= BPM_RANGE[0] && r.bpm <= BPM_RANGE[1];
}

export function linkState(state) {
    if (state === 'connected') return 'live';
    return ['connecting', 'reconnecting', 'waiting'].includes(state) ? 'reconnecting' : 'off';
}

export function createSender({ send, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, minMs = 1000, keepMs = 3000 } = {}) {
    let lastSent = 0;
    let lastBpm = null;
    let pending = null;
    let timer = null;
    function flush() {
        timer = null;
        if (!pending) return;
        const r = pending; pending = null;
        lastSent = now(); lastBpm = r.bpm;
        try { send(r); } catch { /* best effort */ }
    }
    return {
        push(r) {
            if (!r || !Number.isInteger(r.bpm)) return;
            const t = now();
            if (r.bpm === lastBpm && t - lastSent < keepMs) return;
            pending = r;
            if (t - lastSent >= minMs) { if (timer) { clearTimer(timer); timer = null; } flush(); return; }
            if (!timer) timer = setTimer(flush, minMs - (t - lastSent));
        },
        close() { if (timer) clearTimer(timer); timer = null; pending = null; },
    };
}

export function createHeartLink({ bluetooth = globalThis.navigator?.bluetooth, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
    onReading = () => {}, onState = () => {}, timing = {} } = {}) {
    const T = { ...HEART_TIMING, ...timing };
    let device = null;
    let chr = null;
    let state = 'off';
    let error = null;
    let last = null;
    let battery = null;
    let attempt = 0;
    let retryTimer = null;
    let staleTimer = null;
    let quietSince = 0;
    let resubscribed = false;
    let running = false;
    let connecting = false;

    const set = (s, err = null) => { state = s; error = err; try { onState(status()); } catch { /* listener */ } };
    const status = () => ({ state, name: device?.name || null, bpm: last?.bpm ?? null, lastAt: last?.at ?? null, battery, error });

    function onValue(ev) {
        const r = parseHeartRate(ev?.target?.value);
        if (!usable(r)) { if (r && r.contactSupported && !r.contact && state === 'connected') set('waiting'); return; }
        const t = now();
        last = { bpm: r.bpm, at: t };
        attempt = 0;
        armStale(true);
        if (state !== 'connected') set('connected');
        try { onReading({ bpm: r.bpm, at: t, contact: r.contact, rr: r.rr.slice(0, 8), battery }); } catch { /* listener */ }
    }

    function armStale(restart) {
        if (restart) { quietSince = now(); resubscribed = false; }
        if (staleTimer) clearTimer(staleTimer);
        const due = (resubscribed ? T.lostMs : T.resubscribeMs) - (now() - quietSince);
        staleTimer = setTimer(async () => {
            staleTimer = null;
            if (!running || !(state === 'connected' || state === 'waiting')) return;
            if (!resubscribed) {
                resubscribed = true;
                armStale(false);
                // the link is held: switch notifications on again once (the watch app may have paused them)
                try { await chr?.stopNotifications(); await chr?.startNotifications(); } catch { lost('The watch stopped answering'); }
                return;
            }
            lost(`No heart rate for ${Math.round(T.lostMs / 1000)} s although the link was held: the watch app may have stopped broadcasting`);
        }, Math.max(0, due));
    }

    function lost(why) {
        try { chr?.removeEventListener('characteristicvaluechanged', onValue); } catch { /* gone */ }
        chr = null;
        state = 'reconnecting';
        try { if (device?.gatt?.connected) device.gatt.disconnect(); } catch { /* gone */ }
        retryLater(T.firstRetryMs, why);
    }

    function retryLater(ms, why = null) {
        if (!running || !device) return;
        if (staleTimer) { clearTimer(staleTimer); staleTimer = null; }
        if (retryTimer) clearTimer(retryTimer);
        set('reconnecting', why);
        retryTimer = setTimer(() => { retryTimer = null; connect(); }, ms);
    }

    // (a disconnect we asked for ourselves, in lost() or reconnect(), is already being handled)
    const onDisconnected = () => { if (running && !connecting && state !== 'reconnecting') lost('The watch link went down'); };

    async function connect() {
        if (!running || !device || connecting) return;
        connecting = true;
        set(state === 'reconnecting' ? 'reconnecting' : 'connecting');
        try {
            const server = await device.gatt.connect();
            const svc = await server.getPrimaryService('heart_rate');
            const c = await svc.getCharacteristic('heart_rate_measurement');
            c.addEventListener('characteristicvaluechanged', onValue);
            await c.startNotifications();
            chr = c;
            try {
                const b = await server.getPrimaryService('battery_service');
                const v = await (await b.getCharacteristic('battery_level')).readValue();
                battery = v.getUint8(0);
            } catch { battery = null; }   // Heart for Bluetooth has no battery service
            connecting = false;
            set('waiting');
            armStale(true);
        } catch (e) {
            connecting = false;
            const step = T.steps[Math.min(attempt, T.steps.length - 1)];
            attempt += 1;
            retryLater(step, e?.message ? `Could not reach the watch: ${String(e.message).slice(0, 120)}` : 'Could not reach the watch');
        }
    }

    function use(d) {
        if (device && device !== d) { try { device.removeEventListener('gattserverdisconnected', onDisconnected); } catch { /* gone */ } }
        device = d;
        device.addEventListener('gattserverdisconnected', onDisconnected);
        running = true;
        attempt = 0;
        connect();
    }

    return {
        get supported() { return !!bluetooth?.requestDevice; },
        async pick() {
            if (!bluetooth?.requestDevice) throw Object.assign(new Error('This browser has no Web Bluetooth. Use Chrome or Edge in a normal tab.'), { code: 'not_supported' });
            const d = await bluetooth.requestDevice({ filters: [{ services: ['heart_rate'] }], optionalServices: ['battery_service'] });
            use(d);
            return d.name || 'Heart-rate device';
        },
        /** Chrome can list devices this site was allowed before (needs its new permissions backend); otherwise null. */
        async restore(nameHint) {
            if (!bluetooth?.getDevices) return null;
            const list = await bluetooth.getDevices().catch(() => []);
            const d = list.find((x) => x.name === nameHint) || (list.length === 1 ? list[0] : null);
            if (d) use(d);
            return d ? d.name || 'Heart-rate device' : null;
        },
        reconnect() {
            if (!device) return { ok: false, state };
            running = true;
            attempt = 0;
            if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
            if (staleTimer) { clearTimer(staleTimer); staleTimer = null; }
            try { chr?.removeEventListener('characteristicvaluechanged', onValue); } catch { /* gone */ }
            chr = null;
            try { if (device.gatt?.connected) device.gatt.disconnect(); } catch { /* gone */ }
            connecting = false;
            state = 'reconnecting';
            connect();
            return { ok: true, state };
        },
        stop() {
            running = false;
            if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
            if (staleTimer) { clearTimer(staleTimer); staleTimer = null; }
            try { chr?.removeEventListener('characteristicvaluechanged', onValue); } catch { /* gone */ }
            chr = null;
            try { if (device?.gatt?.connected) device.gatt.disconnect(); } catch { /* gone */ }
            set('off');
        },
        status,
    };
}

export default { createHeartLink, createSender, parseHeartRate, usable, linkState, HEART_TIMING };
