'use strict';
/*
 * Heart rate from a Bluetooth LE sensor (Studio 0.2.14): a watch running a heart-rate broadcast app (Heart for Bluetooth on
 * the owner's Galaxy Watch 8 Classic), a Garmin with "Broadcast heart rate", or a chest strap. Replaces Pulsoid's cloud relay:
 * the watch talks to this PC only.
 *
 *   parseHeartRate(bytes)  → { bpm, sixteenBit, contactSupported, contact, energy, rr: [ms] } | null
 *     Heart Rate Measurement, Bluetooth SIG characteristic 0x2A37 (GATT Specification Supplement, 3.113):
 *       byte 0 flags  bit 0  value format: 0 = uint8 BPM, 1 = uint16 BPM (little endian)
 *                     bit 1  sensor contact detected        bit 2  sensor contact status supported
 *                     bit 3  energy expended present (uint16, kJ)
 *                     bit 4  RR intervals present (uint16 each, 1/1024 s), as many as fit in the rest of the packet
 *     A reading with contact supported but not detected is not used (the watch is off the wrist).
 *
 *   createHeartRate({ helperPath, spawnImpl, logger, getSettings, saveDevice, onReading, onStatus, now, setTimer, clearTimer,
 *                     backoff, resubscribeMs, lostMs, holdMs, pauseMs, smooth })   (staleMs: the old name of resubscribeMs)
 *     .start()                 connect to the saved device when heart rate is on (and keep reconnecting)
 *     .stop()                  disconnect and stop the helper
 *     .scan({ all, ms })       → [device]   nearby heart-rate devices, best first (all: every advertiser, named or not)
 *     .discover({ ms, deep, probeLimit })   (0.2.17)
 *                              → { devices: [device], paired: { le, classic }, probes: [probe], summary }
 *                              one scan plus Windows' paired list. deep: then check the likeliest devices that did not
 *                              say they have heart rate (pickProbeTargets, at most probeLimit, probeMs each) over GATT.
 *       device: { address, addressType, name, rssi, connectable, uuids, manufacturers, serviceData, hrIn, hr, paired,
 *                 candidate, reasons, score, probe }
 *     .probe({ address, addressType })  → probe: { address, name, reachable, status, services, hr, measurement, paired }
 *     .choose({ address, name, addressType })   save it and connect
 *   Every scan, discover and probe writes one [heart] line to the log with what was heard, so a failed attempt can be
 *   diagnosed from studio.log alone.
 *
 *   classify(device, pairedHr)  → { hr, candidate, reasons, score }   (0.2.17, pure)
 *     reasons: hr_service (0x180D in the advertisement, the scan response or the service data), paired_hr (paired in
 *     Windows and Windows has seen 0x180D on it), gatt_hr (a probe found 0x180D), samsung (manufacturer id 0x0075),
 *     watch_name (the name looks like a watch, heart-rate sensor or fitness band), unnamed (connectable, no name, not
 *     an Apple or Microsoft beacon). score orders the list: heart rate first, then candidates, then signal strength.
 *   pickProbeTargets(devices, limit)  → the devices worth a GATT check: connectable, no heart rate yet, a candidate.
 *   pickRelocation(devices, saved)    → the advertiser the saved watch moved to, or null. Heart for Bluetooth takes a new
 *     random address every time the app starts (developer's troubleshooting page), so a saved address goes stale unless
 *     Windows has bonded with the watch. Accepted: a heart-rate advertiser with the same name, or the only heart-rate
 *     advertiser nearby when it has no name.
 *   0.2.19, a steadier link:
 *     - the helper opens a bonded watch by its Windows id (no advert needed) and holds the link (GattSession
 *       MaintainConnection), reading Windows' GATT cache first and asking the watch again only after a failure;
 *     - reconnects quickly when the link drops, the connect fails or the helper stops: backoff.steps (1 s, 2 s, 3 s, 5 s),
 *       then every backoff.max (10 s); a good reading starts the steps again;
 *     - (0.2.19 also had a watchdog that re-subscribed after 8 s and reconnected after 16 s without a reading; 0.2.20
 *       replaces it, below);
 *     - every link change, disconnect reason, GATT session status and connect route is written to the log.
 *   0.2.20, pauses are not drops. The owner's Galaxy Watch8 Classic with Heart for Bluetooth often stops sending for 8 to
 *   25 s while Windows keeps the link and the GATT session stays "active" (studio.log, 2026-11-22 00:30-01:28Z: 148 link
 *   lost / reconnect pairs and 251 watchdog re-subscribes in one session, every one with session "active"). 0.2.19 tore
 *   the link down after 16 s of such a pause, which is what the overlay showed as a drop. Now:
 *     - the watchdog counts from the last reading (or the connect). After resubscribeMs (20 s) of silence it switches
 *       notifications on again ONCE on the held link ('resubscribe'), and the state stays 'connected'. Only after lostMs
 *       (60 s) of silence does it give up on the link and reconnect. A pause shorter than that never tears anything down;
 *       readings that come back after a pause are logged once ("readings back after N s").
 *     - a real disconnect stays fast: a 'link' event with connected false (connection_status / session closed), a helper
 *       that stops, or a re-subscribe the watch refuses all reconnect at once (1 s, 2 s, 3 s, 5 s, then every 10 s).
 *       A 'services_changed' event (the watch app restarted its GATT server) still re-subscribes straight away.
 *     - status().holding: the last reading is younger than holdMs (60 s) and is not current (no reading for pauseMs,
 *       5 s, or the link is being restored), so the panel and the overlay keep it, marked, instead of going blank.
 *     - status().notBroadcasting: after a real disconnect, the watch is still known to Windows but its heart-rate service
 *       does not answer AND a scan heard no heart-rate broadcast nearby. That is the watch app (Heart for Bluetooth)
 *       stopped or paused, not Windows or Studio: the status error says so in plain words and the log has one
 *       "the watch app is not broadcasting heart rate" line per outage. Studio cannot start the app; it keeps retrying.
 *   When a connect finds nothing at the saved address, a short scan (at most once every relocateMs, 10 s since 0.2.25;
 *   30 s before) looks for where it moved.
 *   0.2.25: a connect that is still running when the device is forgotten, changed or heart rate is stopped is dropped
 *   quietly (it used to read the cleared device and log an empty "connect failed {}"), no retry is scheduled once heart
 *   rate is stopped, and a watch chosen while an older connect was running is connected as soon as that one ends.
 *     .reconnect()             (0.2.20, the panel's Reconnect button) keep the saved watch and try it now: no waiting
 *                              retry, the backoff steps from the start, the helper started again if it stopped, and the
 *                              relocate scan allowed at once → { ok, state }
 *     .forget()                stop and forget the device
 *     .status()                { state, device, bpm, lastAt, battery, batteryShared, holding, notBroadcasting, contact, rr, error, history }
 *       battery: a percentage the device itself reported (SIG Battery Service 0x180F), never estimated. batteryShared:
 *       null until a connect, then whether the device has that service (Heart for Bluetooth does not: 0.2.19 report).
 *       state: off | idle (no device chosen) | connecting | waiting (connected, no reading yet) | connected | reconnecting | error
 *       A pause in readings keeps state 'connected' (main.js then tells CertiFried the link is 'live').
 *       history: the last 120 smoothed readings, at most one a second, for the sparkline
 *     .close()
 *
 *   createSender({ send, now, setTimer, clearTimer, minMs = 1000, keepMs = 3000 })
 *     .push(reading)   at most one send a second; a repeat of the same BPM only every keepMs. Only real readings are sent:
 *                      during a pause nothing is repeated (a made-up repeat would feed this stream's low / average / high
 *                      and the "held for N s" heart-rate rules with numbers the watch never measured). The server holds
 *                      the last reading for the same 60 s instead (core/stream-bot/heart/service.js HEART_LIMITS.liveMs),
 *                      and Pulsoid only takes over after a real link loss, never during a pause.
 *     .close()
 *
 * Tested in test/heart-rate.test.js with a fake helper process (no Bluetooth needed).
 */
const { spawn: defaultSpawn } = require('node:child_process');
const { EventEmitter } = require('node:events');

const BPM_RANGE = [25, 250];
const HISTORY = 120;

function parseHeartRate(input) {
    let b;
    try { b = Buffer.isBuffer(input) ? input : typeof input === 'string' ? Buffer.from(input, 'hex') : Buffer.from(input || []); } catch { return null; }
    if (b.length < 2) return null;
    const flags = b[0];
    const sixteenBit = (flags & 0x01) !== 0;
    let i = 1;
    if (sixteenBit && b.length < 3) return null;
    const bpm = sixteenBit ? b.readUInt16LE(1) : b[1];
    i += sixteenBit ? 2 : 1;
    const contactSupported = (flags & 0x04) !== 0;
    const contact = contactSupported ? (flags & 0x02) !== 0 : null;
    let energy = null;
    if (flags & 0x08) {
        if (b.length < i + 2) return null;
        energy = b.readUInt16LE(i);
        i += 2;
    }
    const rr = [];
    if (flags & 0x10) {
        for (; i + 1 < b.length; i += 2) rr.push(Math.round((b.readUInt16LE(i) * 1000) / 1024));
    }
    return { bpm, sixteenBit, contactSupported, contact, energy, rr };
}

/** Whether a parsed reading should be shown and sent: worn, and a believable heart rate. */
function usable(r) {
    if (!r) return false;
    if (r.contactSupported && !r.contact) return false;
    return Number.isInteger(r.bpm) && r.bpm >= BPM_RANGE[0] && r.bpm <= BPM_RANGE[1];
}

const cleanAddress = (a) => String(a || '').replace(/[^0-9a-f]/gi, '').toUpperCase();

// ── discovery (0.2.17) ──
const COMPANY = { SAMSUNG: 0x0075, APPLE: 0x004c, MICROSOFT: 0x0006 };
const WATCH_NAME = /watch|galaxy\s*w|gear|wear\s*os|pixel\s*w|ticwatch|fossil|heart|\bhr\b|hrm|pulse|polar|garmin|forerunner|fenix|venu|wahoo|tickr|coospo|magene|amazfit|band|fitbit|whoop|suunto|coros/i;
const NOT_A_WATCH = /\[tv\]|\btv\b|uhd|soundbar|buds|earbuds|speaker|printer|bulb|govee|echo|shield/i;
const SIG_UUID = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/;
// 16-bit SIG UUIDs upper case (180D); 128-bit ones lower case, which also keeps the log's pairing-code filter off them
const shortUuid = (u) => { const s = String(u || '').toLowerCase(); const m = s.match(SIG_UUID); return m ? m[1].toUpperCase() : /^[0-9a-f]{4}$/.test(s) ? s.toUpperCase() : s; };
const hexText = (h, max = 64) => String(h || '').replace(/[^0-9a-f]/gi, '').slice(0, max).toLowerCase();

/** One advertiser from the helper, cleaned: unknown fields become safe defaults, so an older helper still works. */
function normalizeDevice(d = {}) {
    const ms = Array.isArray(d.manufacturers) ? d.manufacturers : [];
    const sd = Array.isArray(d.serviceData) ? d.serviceData : [];
    const uuids = (Array.isArray(d.uuids) ? d.uuids : []).map(shortUuid).filter(Boolean).slice(0, 24);
    const hrIn = ['adv', 'scan_response', 'service_data', 'gatt'].includes(d.hrIn) ? d.hrIn : (d.hr ? 'adv' : null);
    return {
        address: cleanAddress(d.address),
        addressType: d.addressType === 'public' || d.addressType === 'random' ? d.addressType : null,
        name: String(d.name || '').slice(0, 80),
        rssi: Number.isFinite(d.rssi) ? d.rssi : null,
        rssiMax: Number.isFinite(d.rssiMax) && d.rssiMax > -200 ? d.rssiMax : (Number.isFinite(d.rssi) ? d.rssi : null),
        seen: Number.isInteger(d.seen) ? d.seen : 0,
        connectable: d.connectable === undefined ? true : !!d.connectable,
        scanResponse: !!d.scanResponse,
        uuids,
        manufacturers: ms.filter((m) => Number.isInteger(m?.id)).slice(0, 8).map((m) => ({ id: m.id, hex: hexText(m.hex) })),
        serviceData: sd.filter((s) => s && s.uuid).slice(0, 8).map((s) => ({ uuid: shortUuid(s.uuid), hex: hexText(s.hex) })),
        txPower: Number.isFinite(d.txPower) ? d.txPower : null,
        hrIn: hrIn || (uuids.includes('180D') ? 'adv' : null),
        paired: !!d.paired,
        source: d.source === 'paired' ? 'paired' : 'scan',
    };
}

function classify(d, pairedHr = new Set()) {
    const reasons = [];
    const ids = new Set(d.manufacturers.map((m) => m.id));
    if (d.hrIn === 'gatt') reasons.push('gatt_hr');
    else if (d.hrIn) reasons.push('hr_service');
    if (pairedHr.has(d.address)) reasons.push('paired_hr');
    if (ids.has(COMPANY.SAMSUNG)) reasons.push('samsung');
    if (d.name && WATCH_NAME.test(d.name) && !NOT_A_WATCH.test(d.name)) reasons.push('watch_name');
    const beacon = ids.size > 0 && [...ids].every((i) => i === COMPANY.APPLE || i === COMPANY.MICROSOFT);
    if (!d.name && d.connectable && !beacon && !d.hrIn) reasons.push('unnamed');
    const hr = reasons.includes('hr_service') || reasons.includes('gatt_hr') || reasons.includes('paired_hr');
    const namedOther = !!d.name && NOT_A_WATCH.test(d.name);
    const candidate = hr || (!namedOther && (reasons.includes('samsung') || reasons.includes('watch_name') || reasons.includes('unnamed')));
    let score = hr ? 1000 : 0;
    if (reasons.includes('watch_name')) score += 300;
    if (reasons.includes('samsung') && !namedOther) score += 200;
    if (reasons.includes('unnamed')) score += 50;
    if (candidate && d.connectable) score += 25;
    const rssi = d.rssiMax ?? d.rssi;
    score += Number.isFinite(rssi) ? Math.max(0, Math.min(100, rssi + 110)) / 10 : 0;
    return { hr, candidate, reasons, score: Math.round(score * 10) / 10 };
}

const byScore = (a, b) => (b.score - a.score) || ((b.rssiMax ?? -200) - (a.rssiMax ?? -200)) || a.address.localeCompare(b.address);

function pickProbeTargets(devices, limit = 8) {
    return devices.filter((d) => !d.hr && d.candidate && d.connectable && d.address.length === 12)
        .slice().sort(byScore).slice(0, Math.max(0, limit));
}

function pickRelocation(devices, saved) {
    if (!saved) return null;
    const advertising = devices.filter((d) => d.hrIn && d.hrIn !== 'gatt');
    const moved = advertising.filter((d) => d.address !== saved.address);
    const name = String(saved.name || '').trim().toLowerCase();
    if (name) {
        const same = moved.filter((d) => d.name.trim().toLowerCase() === name).sort(byScore);
        if (same.length) return same[0];
    }
    if (advertising.length === 1 && moved.length === 1 && !moved[0].name) return moved[0];
    return null;
}

/** A short text per device for the log: address, type, name, signal, flags, UUIDs, manufacturers, service data. */
function logLine(d) {
    const parts = [d.address, d.addressType || '?', JSON.stringify(d.name || ''), d.rssiMax != null ? `${d.rssiMax}dBm` : 'no-signal'];
    parts.push(`${d.connectable ? 'C' : '-'}${d.scanResponse ? 'S' : '-'}${d.paired ? 'P' : '-'}`);
    if (d.uuids.length) parts.push(`uuids=${d.uuids.join(',')}`);
    if (d.manufacturers.length) parts.push(`mfr=${d.manufacturers.map((m) => `0x${m.id.toString(16).padStart(4, '0')}`).join(',')}`);
    if (d.serviceData.length) parts.push(`sd=${d.serviceData.map((s) => s.uuid).join(',')}`);
    if (d.hrIn) parts.push(`hr=${d.hrIn}`);
    if (d.reasons?.length) parts.push(`why=${d.reasons.join('+')}`);
    if (d.probe) parts.push(`probe=${d.probe.status}${d.probe.hr ? '+hr' : ''}`);
    return parts.join(' ');
}

function createHeartRate({
    helperPath = null, spawnImpl = defaultSpawn, logger = null, getSettings = () => ({ enabled: false, device: null }), saveDevice = () => {},
    onReading = () => {}, onStatus = () => {}, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout,
    backoff = { steps: [1000, 2000, 3000, 5000], max: 10000 }, staleMs = 20000, resubscribeMs = staleMs, lostMs = 60000, holdMs = 60000,
    pauseMs = 5000, smooth = 3, timeoutMs = 15000, relocateMs = 10000, relocateScanMs = 5000, probeMs = 6000, probeLimit = 8,
} = {}) {
    // 0.2.20: the watchdog gives a held link lostMs before it reconnects; never less than the re-subscribe point
    if (!(lostMs > resubscribeMs)) lostMs = resubscribeMs * 2;
    const log = (lvl, m, meta) => { try { logger?.[lvl]?.(`[heart] ${m}`, meta); } catch { /* ignore */ } };
    let proc = null;
    let buf = '';
    let seq = 0;
    const waiting = new Map();
    let state = 'off';
    let error = null;
    let device = null;           // { address, name }
    let battery = null;
    let batteryShared = null;    // 0.2.19: null until a connect says whether the device has the Battery Service
    let last = null;             // { bpm, at, contact, rr }
    let window3 = [];
    const history = [];          // [{ t, bpm }]
    let retryTimer = null;
    let staleTimer = null;
    const steps = Array.isArray(backoff.steps) && backoff.steps.length ? backoff.steps : [backoff.min || 1000];
    let attempt = 0;             // index into steps; past the end every backoff.max
    let resubscribed = false;    // the watchdog already re-subscribed once since the last reading
    let resubscribing = false;
    let quietSince = 0;          // 0.2.20: the watchdog counts from here (the last reading, or the connect)
    let session = null;          // 0.2.20: the GATT session status the helper last reported (for the log)
    let notBroadcasting = false; // 0.2.20: the watch app is not broadcasting (service unreachable, no advert heard)
    const NOT_BROADCASTING = 'The heart-rate app on the watch (Heart for Bluetooth) is not broadcasting: Windows still knows the watch, but its heart-rate service does not answer and no heart-rate broadcast was heard nearby. Open the app on the watch and make sure it is not paused. Studio keeps trying and picks it up by itself.';
    let running = false;
    let connecting = false;
    let lastRelocate = -Infinity;
    let gen = 0;                 // 0.2.25: bumped by halt() (stop, forget, choose): a connect from an older gen is dropped

    function setState(s, err = null) {
        const changed = s !== state || err !== error;
        state = s;
        error = err;
        if (changed) { try { onStatus(status()); } catch { /* ignore */ } }
    }

    function start_() {
        if (proc) return proc;
        if (!helperPath) throw Object.assign(new Error('The Bluetooth helper is missing'), { code: 'not_supported' });
        if (process.platform !== 'win32' && spawnImpl === defaultSpawn) throw Object.assign(new Error('Bluetooth heart rate needs Windows'), { code: 'not_supported' });
        const p = spawnImpl(helperPath, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        proc = p;
        buf = '';
        p.stdout.setEncoding('utf8');
        p.stdout.on('data', (d) => {
            buf += d;
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i).trim();
                buf = buf.slice(i + 1);
                if (!line) continue;
                let m;
                try { m = JSON.parse(line); } catch { continue; }
                if (m.id != null && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); w(m); continue; }
                onHelperEvent(m);
            }
        });
        p.stdin.on('error', () => { /* gone; exit handler */ });
        p.on('exit', (code) => {
            if (proc !== p) return;
            proc = null;
            for (const w of waiting.values()) w({ ok: false, error: 'failed', message: 'The Bluetooth helper stopped' });
            waiting.clear();
            log('info', 'Bluetooth helper stopped', { code });
            if (running && device) lost('The Bluetooth helper stopped');
        });
        p.on('error', (e) => log('warn', 'Bluetooth helper could not start', { error: e.message }));
        return p;
    }

    function call(op, params = {}, ms = timeoutMs) {
        let p;
        try { p = start_(); } catch (e) { return Promise.reject(e); }
        return new Promise((resolve, reject) => {
            const id = ++seq;
            const timer = setTimer(() => { waiting.delete(id); reject(Object.assign(new Error('The heart-rate device did not answer'), { code: 'timeout' })); }, ms + 1000);
            timer?.unref?.();
            waiting.set(id, (m) => {
                clearTimer(timer);
                if (m.ok) return resolve(m);
                reject(Object.assign(new Error(messageFor(m.error, m.message)), { code: m.error || 'failed' }));
            });
            try { p.stdin.write(`${JSON.stringify({ id, op, ...params })}\n`); } catch { waiting.delete(id); clearTimer(timer); reject(Object.assign(new Error('The Bluetooth helper is not running'), { code: 'failed' })); }
        });
    }

    const nextDelay = () => { const d = attempt < steps.length ? steps[attempt] : (backoff.max || 10000); attempt++; return Math.min(d, backoff.max || d); };

    function messageFor(code, msg) {
        switch (code) {
            case 'no_adapter': return 'Bluetooth is off, or this PC has no Bluetooth adapter. Turn it on in Windows Settings.';
            case 'not_found': return 'The watch was not found. Check that the heart-rate app on the watch is broadcasting and the watch is near this PC.';
            case 'no_service': return 'That device does not send heart rate over Bluetooth.';
            case 'access_denied': return 'Windows refused the connection. Remove the watch under Windows Settings, Bluetooth and devices, then choose it here again.';
            case 'timeout': return 'The heart-rate device did not answer.';
            case 'unreachable': return 'The watch did not answer at its last address. Open the heart-rate app on the watch so it broadcasts again.';
            default: return String(msg || code || 'failed').slice(0, 200);
        }
    }

    function onHelperEvent(m) {
        if (m.type === 'hr') {
            if (!device || cleanAddress(m.address) !== device.address) return;
            reading(parseHeartRate(m.hex));
        } else if (m.type === 'battery') {
            const p = Number(m.percent);
            if (Number.isInteger(p) && p >= 0 && p <= 100) { battery = p; try { onStatus(status()); } catch { /* ignore */ } }
        } else if (m.type === 'link') {
            if (!device || cleanAddress(m.address) !== device.address) return;
            if (m.session) session = String(m.session).slice(0, 40);
            log('info', `link ${m.connected ? 'up' : 'down'}`, { address: device.address, why: String(m.why || '').slice(0, 40) || null, at: String(m.at || '').slice(0, 30) || null, session: m.session ? String(m.session).slice(0, 40) : null, state });
            if (m.connected) { if (state === 'reconnecting' || state === 'connecting') setState(last && now() - last.at < resubscribeMs ? 'connected' : 'waiting'); }
            // a real disconnect (the link or the GATT session closed): reconnect at once, no waiting for the watchdog
            else if (running) lost('The watch disconnected');
        } else if (m.type === 'services_changed') {
            if (!device || cleanAddress(m.address) !== device.address) return;
            log('info', 'the watch changed its Bluetooth services (the app restarted?)', { address: device.address, at: String(m.at || '').slice(0, 30) || null });
            resubscribe('services_changed');
        } else if (m.type === 'log') log('info', 'Bluetooth helper', { message: String(m.message || '').slice(0, 200) });
    }

    function reading(r) {
        if (!usable(r)) {
            if (r && r.contactSupported && !r.contact && state === 'connected') setState('waiting');
            return;
        }
        window3.push(r.bpm);
        if (window3.length > Math.max(1, smooth)) window3 = window3.slice(-Math.max(1, smooth));
        const bpm = Math.round(window3.reduce((a, x) => a + x, 0) / window3.length);
        const t = now();
        // 0.2.20: one line when readings come back after a pause the watchdog noticed (the link was held throughout)
        if (last && state === 'connected' && t - last.at >= resubscribeMs) log('info', `readings back after ${Math.round((t - last.at) / 1000)} s (the link was held)`, { pausedMs: t - last.at, session });
        if (notBroadcasting) { notBroadcasting = false; log('info', 'the watch app is broadcasting heart rate again'); }
        last = { bpm, at: t, contact: r.contact, rr: r.rr.slice(0, 8), raw: r.bpm };
        const prev = history[history.length - 1];
        if (!prev || t - prev.t >= 1000) { history.push({ t, bpm }); if (history.length > HISTORY) history.shift(); } else prev.bpm = bpm;
        attempt = 0;
        resubscribed = false;
        armStale();
        if (state !== 'connected') setState('connected');
        try { onReading({ bpm, at: t, contact: r.contact, rr: last.rr, battery }); } catch { /* ignore */ }
    }

    /**
     * The watchdog (0.2.20), counted from quietSince (the last reading, or the connect). A pause is normal for this watch,
     * so the link is kept: at resubscribeMs (20 s) notifications are switched on again once on the held link, and only at
     * lostMs (60 s) is the link given up and reconnected. restart: a reading or a connect starts the count again.
     */
    function armStale(restart = true) {
        if (restart) { quietSince = now(); resubscribed = false; }
        if (staleTimer) clearTimer(staleTimer);
        const due = (resubscribed ? lostMs : resubscribeMs) - (now() - quietSince);
        staleTimer = setTimer(() => {
            staleTimer = null;
            if (!running || !device || !(state === 'connected' || state === 'waiting')) return;
            if (!resubscribed) { resubscribed = true; armStale(false); resubscribe('watchdog'); return; }
            lost(`No heart rate for ${Math.round(lostMs / 1000)} s although the link was held: the watch app may have stopped broadcasting`);
        }, Math.max(0, due));
        staleTimer?.unref?.();
    }

    async function resubscribe(why) {
        if (!running || !device || resubscribing || connecting) return;
        resubscribing = true;
        const ageMs = last ? now() - last.at : null;
        log('info', 'switching heart-rate notifications on again', { why, lastReadingMsAgo: ageMs, session, holdingLinkUntilMs: why === 'watchdog' ? lostMs : null });
        try {
            const r = await call('resubscribe', {}, 8000);
            if (r.session) session = String(r.session).slice(0, 40);
            log('info', 'notifications on again', { cache: r.cache ? String(r.cache).slice(0, 20) : null, session: r.session ? String(r.session).slice(0, 40) : null });
            // the count goes on from the last reading: a re-subscribe that answers is not a reading
            if (running && device && (state === 'connected' || state === 'waiting')) armStale(false);
        } catch (e) {
            log('info', 'resubscribe failed', { code: e.code, why });
            if (running && device) lost(`The watch stopped answering (${e.code || 'failed'})`);
        } finally { resubscribing = false; }
    }

    function lost(why) {
        if (staleTimer) { clearTimer(staleTimer); staleTimer = null; }
        window3 = [];
        resubscribed = false;
        if (!running || !device) return;
        if (state !== 'reconnecting') log('info', 'link lost', { why, lastReadingMsAgo: last ? now() - last.at : null });
        setState('reconnecting', why);
        scheduleRetry();
    }

    function scheduleRetry() {
        if (retryTimer || !running || !device) return;
        const wait = nextDelay();
        log('info', 'reconnecting', { inMs: wait });
        retryTimer = setTimer(() => { retryTimer = null; connect().catch(() => {}); }, wait);
        retryTimer?.unref?.();
    }

    async function connect() {
        if (!running || !device || connecting) return;
        connecting = true;
        const my = gen;
        // 0.2.25: the device was forgotten, changed or heart rate stopped while this connect was waiting
        const stale = () => my !== gen || !running || !device;
        let moved = false;
        if (state !== 'reconnecting') setState('connecting');
        try {
            const params = { address: device.address };
            if (device.addressType) params.addressType = device.addressType;
            const r = await call('connect', params, timeoutMs);
            if (stale()) { log('info', 'connect dropped: the watch was changed or forgotten while it ran', { address: params.address }); return; }
            battery = Number.isInteger(r.battery) && r.battery >= 0 && r.battery <= 100 ? r.battery : null;
            batteryShared = typeof r.batteryService === 'boolean' ? r.batteryService : (battery != null ? true : null);
            if (r.name && !device.name) device.name = String(r.name).slice(0, 80);
            resubscribed = false;
            if (!running) return;
            if (r.session) session = String(r.session).slice(0, 40);
            if (notBroadcasting) { notBroadcasting = false; log('info', 'the watch heart-rate service answers again'); }
            log('info', 'connected', {
                address: device.address, name: device.name, battery, batteryShared,
                via: r.via ? String(r.via).slice(0, 20) : null, cache: r.cache ? String(r.cache).slice(0, 20) : null, session: r.session ? String(r.session).slice(0, 40) : null,
            });
            setState(last && now() - last.at < resubscribeMs ? 'connected' : 'waiting');
            armStale();
        } catch (e) {
            if (stale()) { log('info', 'connect dropped: the watch was changed or forgotten while it ran', { code: e.code || null }); return; }
            log('info', 'connect failed', { code: e.code || 'error', address: device.address, ...(e.code ? {} : { message: String(e.message || e).slice(0, 160) }) });
            if (e.code === 'not_supported' || e.code === 'no_adapter') { setState('error', e.message); scheduleRetry(); return; }
            setState('reconnecting', notBroadcasting ? NOT_BROADCASTING : e.message);
            const rel = ['not_found', 'unreachable', 'timeout', 'no_service'].includes(e.code) ? await relocate(my) : false;
            if (stale()) return;
            if (rel === 'moved') moved = true;
            else {
                // 0.2.20: the service does not answer and nobody nearby broadcasts heart rate: the watch app is not running
                if (rel === 'silent' && ['unreachable', 'no_service', 'timeout'].includes(e.code) && running && device) {
                    if (!notBroadcasting) log('info', 'the watch app is not broadcasting heart rate', { address: device.address, code: e.code, session, lastReadingMsAgo: last ? now() - last.at : null });
                    notBroadcasting = true;
                    setState('reconnecting', NOT_BROADCASTING);
                }
                scheduleRetry();
            }
        } finally {
            connecting = false;
            // 0.2.25: a watch chosen (or Reconnect pressed) while this older connect ran was turned away by `connecting`: try it now
            if (my !== gen && running && device) connect().catch(() => {});
        }
        // found where the watch went: try the new address straight away
        if (moved) { attempt = 0; return connect(); }
    }

    /**
     * The watch app takes a new random address each time it starts: look for it once in a while and follow it.
     * → 'moved' (follow it now), 'silent' (0.2.20: the scan worked and heard no heart-rate broadcast at all) or false.
     */
    async function relocate(my = gen) {
        if (!relocateMs || !running || !device || now() - lastRelocate < relocateMs) return false;
        lastRelocate = now();
        let devices;
        try { devices = (await scanRaw(relocateScanMs)).map(normalizeDevice); } catch (e) { log('info', 'relocate scan failed', { code: e.code }); return false; }
        if (my !== gen) return false;   // 0.2.25: never move a device chosen while this scan ran
        const hrSeen = devices.filter((d) => d.hrIn).map(logLine);
        const to = running && device ? pickRelocation(devices, device) : null;
        log('info', 'relocate scan', { saved: device?.address, heard: devices.length, hr: hrSeen, movedTo: to ? to.address : null });
        if (!to || !running || !device) return hrSeen.length === 0 ? 'silent' : false;
        const from = device.address;
        device = { address: to.address, name: device.name || to.name, ...(to.addressType ? { addressType: to.addressType } : {}) };
        try { saveDevice({ address: device.address, name: device.name, addressType: device.addressType || null }); } catch { /* keep going with it in memory */ }
        log('info', 'the watch moved to a new address', { from, to: to.address, name: device.name });
        return 'moved';
    }

    async function scanRaw(ms) {
        const t = Math.max(1000, Math.min(20000, Number(ms) || 6000));
        const r = await call('scan', { ms: t, all: true }, t + 3000);
        return Array.isArray(r.devices) ? r.devices : [];
    }

    function status() {
        const age = last ? now() - last.at : null;
        return {
            state, error, device: device ? { ...device } : null, battery, batteryShared,
            // 0.2.20: held for holdMs (60 s) while it is not current: a pause on a held link, or the link being restored
            holding: !!last && state !== 'off' && state !== 'idle' && age < holdMs && (state !== 'connected' || age >= pauseMs),
            notBroadcasting,
            bpm: last ? last.bpm : null, lastAt: last ? last.at : null, contact: last ? last.contact : null, rr: last ? last.rr : [],
            history: history.map((h) => h.bpm),
        };
    }

    function halt() {
        gen++;
        running = false;
        if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
        if (staleTimer) { clearTimer(staleTimer); staleTimer = null; }
        attempt = 0;
        resubscribed = false;
        notBroadcasting = false;
        window3 = [];
    }

    const api = Object.assign(new EventEmitter(), {
        start() {
            const s = getSettings() || {};
            const d = s.device && s.device.address ? { address: cleanAddress(s.device.address), name: s.device.name ? String(s.device.name).slice(0, 80) : '' } : null;
            if (d && (s.device.addressType === 'random' || s.device.addressType === 'public')) d.addressType = s.device.addressType;
            if (!s.enabled) { api.stop(); setState('off'); return; }
            if (!d || d.address.length !== 12) { halt(); device = null; setState('idle'); return; }
            if (running && device && device.address === d.address) return;
            device = d;
            running = true;
            attempt = 0;
            connect().catch(() => {});
        },
        stop() {
            const was = running;
            halt();
            if (proc && was) call('disconnect', {}, 3000).catch(() => {});
            setState(getSettings()?.enabled ? 'idle' : 'off');
        },
        async scan({ all = false, ms = 8000 } = {}) {
            const r = await api.discover({ ms, deep: false });
            return all ? r.devices : r.devices.filter((d) => d.hr);
        },
        /** One scan plus Windows' paired list; deep: then GATT-check the likeliest devices. Logged as one [heart] line. */
        async discover({ ms = 8000, deep = false, probeLimit: limit = probeLimit } = {}) {
            const started = now();
            const t = Math.max(1000, Math.min(20000, Number(ms) || 8000));
            const raw = await scanRaw(t);
            let paired = { le: [], classic: [] };
            try {
                const p = await call('paired', { check: false }, 10000);
                paired = { le: Array.isArray(p.le) ? p.le : [], classic: Array.isArray(p.classic) ? p.classic : [] };
            } catch (e) { log('info', 'paired list failed', { code: e.code }); }
            const pairedLe = paired.le.map((d) => ({ ...normalizeDevice(d), hrIn: null, connected: !!d.connected, hr: !!d.hr, status: String(d.status || '') }))
                .filter((d) => d.address.length === 12);
            const pairedHr = new Set(pairedLe.filter((d) => d.hr).map((d) => d.address));
            const byAddr = new Map();
            for (const d of raw.map(normalizeDevice)) if (d.address.length === 12) byAddr.set(d.address, d);
            for (const p of pairedLe) {
                const seen = byAddr.get(p.address);
                if (seen) { seen.paired = true; if (!seen.name && p.name) seen.name = p.name; if (!seen.addressType) seen.addressType = p.addressType; }
                else if (p.hr || WATCH_NAME.test(p.name)) byAddr.set(p.address, { ...p, paired: true, source: 'paired', rssi: null, rssiMax: null, connectable: true });
            }
            let devices = [...byAddr.values()].map((d) => ({ ...d, ...classify(d, pairedHr) }));
            const probes = [];
            if (deep) {
                for (const target of pickProbeTargets(devices, limit)) {
                    let pr;
                    try { pr = await api.probe({ address: target.address, addressType: target.addressType, ms: probeMs, quiet: true }); } catch (e) { pr = { address: target.address, status: e.code || 'failed', reachable: false, hr: false, services: [] }; }
                    probes.push(pr);
                    target.probe = pr;
                    if (pr.hr) Object.assign(target, { hrIn: 'gatt' }, classify({ ...target, hrIn: 'gatt' }, pairedHr));
                }
            }
            devices = devices.sort(byScore);
            const summary = {
                ms: t, deep: !!deep, tookMs: now() - started, heard: raw.length, named: devices.filter((d) => d.name && d.source === 'scan').length,
                hr: devices.filter((d) => d.hr).length, hrAdvertising: devices.filter((d) => d.hrIn && d.hrIn !== 'gatt').length,
                pairedHr: pairedHr.size, candidates: devices.filter((d) => d.candidate && !d.hr).length,
                samsung: devices.filter((d) => d.reasons.includes('samsung')).length, probed: probes.length, probedHr: probes.filter((p) => p.hr).length,
            };
            log('info', `scan: heard ${summary.heard}, advertising heart rate ${summary.hrAdvertising}, paired with heart rate ${summary.pairedHr}, candidates ${summary.candidates}${deep ? `, checked ${summary.probed}, heart rate found ${summary.probedHr}` : ''}`, {
                ...summary,
                paired: [...pairedLe.map((p) => `LE ${p.address} ${JSON.stringify(p.name)} hr=${p.hr ? p.status : 'no'}${p.connected ? ' connected' : ''}`),
                    ...paired.classic.slice(0, 10).map((c) => `classic ${cleanAddress(c.address)} ${JSON.stringify(String(c.name || '').slice(0, 60))}${c.connected ? ' connected' : ''}`)],
                devices: devices.slice(0, 40).map(logLine),
                probes: probes.map((p) => `${p.address} ${p.status}${p.hr ? ' HR' : ''} [${(p.services || []).join(',')}]`),
            });
            return {
                devices,
                paired: { le: pairedLe.map(({ address, name, hr, connected, status }) => ({ address, name, hr, connected, status })),
                    classic: paired.classic.slice(0, 30).map((c) => ({ address: cleanAddress(c.address), name: String(c.name || '').slice(0, 80), connected: !!c.connected })) },
                probes, summary,
            };
        },
        /** Connect to one device, list its GATT services (uncached) and let go. Never pairs. */
        async probe({ address, addressType, ms = probeMs, quiet = false } = {}) {
            const a = cleanAddress(address);
            if (a.length !== 12) throw Object.assign(new Error('Pick a device from the list.'), { code: 'bad_params' });
            const t = Math.max(2000, Math.min(20000, Number(ms) || probeMs));
            const params = { address: a, ms: t };
            if (addressType === 'random' || addressType === 'public') params.addressType = addressType;
            let r;
            try { r = await call('probe', params, t + 2000); } catch (e) {
                log('info', 'probe failed', { address: a, code: e.code });
                throw e;
            }
            const out = {
                address: a, name: String(r.name || '').slice(0, 80), reachable: !!r.reachable, status: String(r.status || 'unknown').slice(0, 40),
                services: (Array.isArray(r.services) ? r.services : []).map(shortUuid).slice(0, 40), hr: !!r.hr, measurement: !!r.measurement,
                battery: !!r.battery, paired: !!r.paired, ms: Number.isFinite(r.ms) ? r.ms : null,
            };
            log('info', `probe ${a}: ${out.status}${out.hr ? ', heart rate found' : ''}${quiet ? ' (deep scan)' : ''}`, out);
            return out;
        },
        choose({ address, name, addressType } = {}) {
            const a = cleanAddress(address);
            if (a.length !== 12) throw Object.assign(new Error('Pick a device from the list.'), { code: 'bad_params' });
            halt();
            last = null;
            battery = null;
            batteryShared = null;
            history.length = 0;
            device = null;
            lastRelocate = -Infinity;
            // addressType is always written (null when unknown): settings are deep-merged, so leaving it out would keep the old one
            const d = { address: a, name: String(name || '').slice(0, 80), addressType: addressType === 'random' || addressType === 'public' ? addressType : null };
            saveDevice(d);
            log('info', 'device chosen', { ...d });
            api.start();
            return status();
        },
        /**
         * 0.2.20: the panel's Reconnect button. Keeps the saved watch and tries it now: cancels a waiting retry, starts
         * the 1 s, 2 s, 3 s, 5 s steps again, clears the watchdog, starts the helper again if it stopped, and connects
         * (by the bond / Windows id, as always). If the saved address does not answer, the relocate scan may run at once
         * instead of waiting relocateMs. → { ok, state } once the attempt is over; refused without a saved device.
         */
        async reconnect() {
            const s = getSettings() || {};
            if (!s.enabled) throw Object.assign(new Error('Turn heart rate on first.'), { code: 'off' });
            if (!device) {
                const a = s.device && s.device.address ? cleanAddress(s.device.address) : '';
                if (a.length !== 12) throw Object.assign(new Error('Choose your watch first.'), { code: 'no_device' });
                device = { address: a, name: s.device.name ? String(s.device.name).slice(0, 80) : '' };
                if (s.device.addressType === 'random' || s.device.addressType === 'public') device.addressType = s.device.addressType;
            }
            log('info', 'reconnect asked for in the panel', { address: device.address, state, lastReadingMsAgo: last ? now() - last.at : null });
            if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
            if (staleTimer) { clearTimer(staleTimer); staleTimer = null; }
            attempt = 0;
            resubscribed = false;
            lastRelocate = -Infinity;
            running = true;
            if (connecting) return { ok: true, state, busy: true };
            if (state !== 'reconnecting') setState('connecting');
            await connect();   // start_() inside call() starts the helper again when it has stopped
            return { ok: state === 'connected' || state === 'waiting', state };
        },
        forget() {
            api.stop();
            device = null;
            last = null;
            battery = null;
            batteryShared = null;
            history.length = 0;
            saveDevice(null);
            setState(getSettings()?.enabled ? 'idle' : 'off');
        },
        status,
        close() {
            halt();
            const p = proc;
            proc = null;
            if (p) { try { p.stdin.end(); } catch { /* gone */ } const t = setTimer(() => { try { p.kill(); } catch { /* gone */ } }, 1500); t?.unref?.(); }
        },
        _reading: reading,
    });
    return api;
}

function createSender({ send, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout, minMs = 1000, keepMs = 3000 } = {}) {
    let lastSent = 0;
    let lastBpm = null;
    let pending = null;
    let timer = null;
    function flush() {
        timer = null;
        if (!pending) return;
        const r = pending;
        pending = null;
        lastSent = now();
        lastBpm = r.bpm;
        try { send(r); } catch { /* best effort */ }
    }
    return {
        push(r) {
            if (!r || !Number.isInteger(r.bpm)) return;
            const t = now();
            if (r.bpm === lastBpm && t - lastSent < keepMs) return;
            pending = r;
            if (t - lastSent >= minMs) { if (timer) { clearTimer(timer); timer = null; } flush(); return; }
            if (!timer) { timer = setTimer(flush, minMs - (t - lastSent)); timer?.unref?.(); }
        },
        close() { if (timer) clearTimer(timer); timer = null; pending = null; },
    };
}

module.exports = {
    parseHeartRate, usable, createHeartRate, createSender, BPM_RANGE,
    normalizeDevice, classify, pickProbeTargets, pickRelocation, logLine, COMPANY,
};
