'use strict';
/*
 * Studio 0.2.14 heart rate (src/main/heart-rate.js) with a simulated Bluetooth device: the helper process is a fake that
 * answers scan / connect like heart-ble-helper.exe and pushes 0x2A37 notifications. No Bluetooth adapter or watch is used.
 *   parser    uint8 and uint16 BPM, sensor contact (supported / detected / not supported), energy expended, RR intervals
 *   reader    scan, choose, smoothing, the sparkline history, contact lost, link drop and stale data → reconnect with
 *             1 s, 2 s, 3 s, 5 s then every 10 s (0.2.19), the watchdog's resubscribe, battery, forget
 *   pauses    (0.2.20) a 25 s pause on a held link (GATT session active) is not a drop: no 'link lost', no reconnect,
 *             the last reading held; a real disconnect still reconnects after 1 s; 70 s of silence is a drop (lost at
 *             60 s); a watch app that stopped broadcasting is named as such in the status and the log
 *   sender    at most one send a second, repeats only every 3 s
 *   wiring    main.js, preload, the window, the helper's build script and packaging
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { parseHeartRate, usable, createHeartRate, createSender } = require('../src/main/heart-rate');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const hex = (...b) => Buffer.from(b).toString('hex');

// ── a fake clock and timers ──
function clock(start = 1_000_000) {
    let t = start;
    let id = 0;
    const timers = new Map();
    return {
        now: () => t,
        setTimer: (fn, ms) => { const k = ++id; timers.set(k, { at: t + ms, fn }); return k; },
        clearTimer: (k) => { timers.delete(k); },
        pending: () => [...timers.values()].map((x) => x.at - t).sort((a, b) => a - b),
        async advance(ms) {
            const end = t + ms;
            for (;;) {
                const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
                if (!next || next[1].at > end) break;
                t = next[1].at;
                timers.delete(next[0]);
                next[1].fn();
                await new Promise((r) => setImmediate(r));
            }
            t = end;
            await new Promise((r) => setImmediate(r));
        },
    };
}

// ── a fake heart-ble-helper.exe with one simulated watch ──
function fakeHelper({ devices = [{ address: 'C0FFEE123456', name: 'Galaxy Watch8 Classic (A1B2)', rssi: -58, hr: true }], connectOk = true } = {}) {
    // failCode: what a failed connect answers; scanDevices: what a scan hears (null: the devices above); session: the
    // GATT session status the real helper reports ('active' while Windows holds the link)
    const sim = { spawned: 0, sent: [], proc: null, connectOk, failCode: 'not_found', scanDevices: null, session: 'active', hold: false, held: [] };
    sim.spawn = () => {
        sim.spawned++;
        const p = new EventEmitter();
        p.stdout = new EventEmitter();
        p.stdout.setEncoding = () => {};
        p.stdin = new EventEmitter();
        p.stdin.write = (line) => {
            const m = JSON.parse(line);
            sim.sent.push(m);
            setImmediate(() => {
                const heard = sim.scanDevices || devices;
                if (m.op === 'scan') sim.out({ id: m.id, ok: true, devices: m.all ? [...heard, { address: 'AA0000000001', name: 'Bespoke Washer', rssi: -88, hr: false }] : heard });
                else if (m.op === 'connect' && sim.hold) {
                    // 0.2.25: keep the answer back so a test can forget / choose while the connect is still running
                    sim.held.push((ok = sim.connectOk) => (ok
                        ? (sim.out({ type: 'link', address: m.address, connected: true, why: 'connect', session: sim.session }), sim.out({ id: m.id, ok: true, name: 'Galaxy Watch8 Classic', battery: 71, via: 'bond', cache: 'cached', session: sim.session }))
                        : sim.out({ id: m.id, ok: false, error: sim.failCode, message: sim.failCode })));
                } else if (m.op === 'connect') {
                    if (sim.connectOk) { sim.out({ type: 'link', address: m.address, connected: true, why: 'connect', session: sim.session }); sim.out({ id: m.id, ok: true, name: 'Galaxy Watch8 Classic', battery: 71, via: 'bond', cache: 'cached', session: sim.session }); }
                    else sim.out({ id: m.id, ok: false, error: sim.failCode, message: sim.failCode });
                } else if (m.op === 'resubscribe') {
                    sim.out({ id: m.id, ok: true, cache: 'cached', session: sim.session });
                } else sim.out({ id: m.id, ok: true });
            });
            return true;
        };
        p.stdin.end = () => {};
        p.kill = () => p.emit('exit', 0);
        sim.proc = p;
        setImmediate(() => sim.out({ type: 'ready' }));
        return p;
    };
    sim.out = (o) => sim.proc.stdout.emit('data', `${JSON.stringify(o)}\n`);
    sim.notify = (bytes, address = 'C0FFEE123456') => sim.out({ type: 'hr', address, hex: hex(...bytes) });
    return sim;
}
const tick = () => new Promise((r) => setImmediate(r));

// ── parser ──
// The built Windows binaries (*.exe, *.dll) are kept out of git, so GitHub's runner checks out a
// tree without them. There these checks skip; on a machine that builds Studio they still run.
const SOURCE_ONLY = !!process.env.GITHUB_ACTIONS;

test('0x2A37: uint8 and uint16 values, contact, energy and RR intervals', () => {
    assert.deepEqual(parseHeartRate(Buffer.from([0x00, 72])), { bpm: 72, sixteenBit: false, contactSupported: false, contact: null, energy: null, rr: [] });
    assert.equal(parseHeartRate(Buffer.from([0x01, 0x8c, 0x00])).bpm, 140, 'uint16 little endian');
    assert.equal(parseHeartRate(Buffer.from([0x01, 0x2c, 0x01])).bpm, 300);
    assert.equal(parseHeartRate([0x01, 0x8c]), null, 'uint16 flag with one value byte');
    assert.equal(parseHeartRate([0x00]), null);
    assert.equal(parseHeartRate(null), null);
    const worn = parseHeartRate([0x06, 88]);
    assert.deepEqual([worn.contactSupported, worn.contact], [true, true]);
    const off = parseHeartRate([0x04, 88]);
    assert.deepEqual([off.contactSupported, off.contact], [true, false]);
    assert.equal(parseHeartRate([0x02, 88]).contact, null, 'bit 1 alone means nothing when contact is not supported');
    // RR intervals in 1/1024 s: 1024 → 1000 ms, 820 → 801 ms
    const rr = parseHeartRate([0x10, 60, 0x00, 0x04, 0x34, 0x03]);
    assert.deepEqual(rr.rr, [1000, 801]);
    // energy expended (uint16 kJ) comes before the RR intervals; with a uint16 value too
    const all = parseHeartRate([0x1f, 0x9b, 0x00, 0x10, 0x02, 0x00, 0x03]);
    assert.deepEqual([all.bpm, all.energy, all.contact, all.rr], [155, 528, true, [750]]);
    assert.equal(parseHeartRate([0x08, 70, 0x01]), null, 'energy flag without its two bytes');
    assert.deepEqual(parseHeartRate([0x10, 70, 0x00, 0x04, 0x99]).rr, [1000], 'an odd trailing byte is ignored');
    assert.equal(parseHeartRate('0048').bpm, 72, 'hex text from the helper');
});

test('usable: worn and believable only', () => {
    assert.equal(usable(parseHeartRate([0x00, 72])), true);
    assert.equal(usable(parseHeartRate([0x06, 72])), true);
    assert.equal(usable(parseHeartRate([0x04, 72])), false, 'contact supported but not detected');
    assert.equal(usable(parseHeartRate([0x00, 0])), false);
    assert.equal(usable(parseHeartRate([0x01, 0x2c, 0x01])), false, '300 BPM');
    assert.equal(usable(null), false);
});

// ── the reader ──
function reader(sim, c, extra = {}) {
    const settings = { enabled: true, device: null, share: true };
    const readings = [];
    const states = [];
    const lines = [];
    const logger = { info: (m, meta) => lines.push(`${m} ${meta ? JSON.stringify(meta) : ''}`), warn: (m, meta) => lines.push(`${m} ${meta ? JSON.stringify(meta) : ''}`) };
    const hr = createHeartRate({
        helperPath: 'heart-ble-helper.exe', spawnImpl: sim.spawn, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, logger,
        getSettings: () => settings, saveDevice: (d) => { settings.device = d; },
        onReading: (r) => readings.push(r), onStatus: (s) => states.push(s.state), ...extra,
    });
    return { hr, settings, readings, states, lines };
}
const count = (lines, start) => lines.filter((l) => l.startsWith(start)).length;

test('reader: scan, choose, readings smoothed over 3, history, battery', async () => {
    const sim = fakeHelper();
    const c = clock();
    const { hr, settings, readings } = reader(sim, c);
    hr.start();
    assert.equal(hr.status().state, 'idle', 'on, but no device chosen');
    const list = await hr.scan({});
    assert.deepEqual(list.map((d) => [d.address, d.hr]), [['C0FFEE123456', true]]);
    const every = await hr.scan({ all: true });
    assert.equal(every.length, 2);
    assert.equal(every[0].hr, true, 'heart-rate sensors first');
    assert.equal(sim.sent.find((m) => m.op === 'scan' && m.all).all, true);
    hr.choose({ address: 'c0:ff:ee:12:34:56', name: 'Galaxy Watch8 Classic (A1B2)' });
    assert.deepEqual(settings.device, { address: 'C0FFEE123456', name: 'Galaxy Watch8 Classic (A1B2)', addressType: null });
    await tick(); await tick();
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, 1);
    assert.equal(hr.status().state, 'waiting', 'connected, no reading yet');
    assert.equal(hr.status().battery, 71);
    for (const b of [90, 93, 99]) { sim.notify([0x06, b]); await c.advance(1000); }
    assert.deepEqual(readings.map((r) => r.bpm), [90, 92, 94], 'running mean of the last three');
    assert.equal(hr.status().state, 'connected');
    sim.notify([0x16, 120, 0x00, 0x04]);
    assert.deepEqual(readings.at(-1).rr, [1000]);
    assert.equal(readings.at(-1).contact, true);
    assert.equal(hr.status().history.length, 4);
    sim.notify([0x06, 121]);
    assert.equal(hr.status().history.length, 4, 'at most one history point a second');
    await c.advance(1000);
    sim.notify([0x06, 120]);
    assert.equal(hr.status().history.length, 5);
    sim.out({ type: 'battery', address: 'C0FFEE123456', percent: 64 });
    assert.equal(hr.status().battery, 64);
    sim.notify([0x00, 200], 'AABBCCDDEEFF');
    assert.notEqual(readings.at(-1).bpm, 200, 'notifications from another device are ignored');
    hr.close();
});

test('reader: watch off the wrist, link lost, stale data and a failed connect all reconnect quickly (0.2.19 schedule)', async () => {
    const sim = fakeHelper();
    const c = clock();
    const { hr, readings } = reader(sim, c, { relocateMs: 0 });
    hr.choose({ address: 'C0FFEE123456', name: 'Watch' });
    await tick(); await tick();
    sim.notify([0x06, 80]);
    assert.equal(hr.status().state, 'connected');
    sim.notify([0x04, 80]);
    assert.equal(hr.status().state, 'waiting', 'contact lost: no reading is used');
    assert.equal(readings.length, 1);
    sim.notify([0x06, 81]);
    assert.equal(hr.status().state, 'connected');

    sim.out({ type: 'link', address: 'C0FFEE123456', connected: false });
    assert.equal(hr.status().state, 'reconnecting');
    assert.equal(c.pending()[0], 1000, 'first retry after 1 s');
    sim.connectOk = false;
    await c.advance(1000);
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, 2);
    assert.match(hr.status().error, /not found/i);
    assert.equal(c.pending()[0], 2000, 'then 2 s');
    await c.advance(2000);
    assert.equal(c.pending()[0], 3000, 'then 3 s');
    await c.advance(3000);
    assert.equal(c.pending()[0], 5000, 'then 5 s');
    await c.advance(5000);
    assert.equal(c.pending()[0], 10000, 'then 10 s');
    await c.advance(10000);
    assert.equal(c.pending()[0], 10000, 'capped at 10 s');
    sim.connectOk = true;
    await c.advance(10000);
    assert.equal(hr.status().state, 'waiting');
    sim.notify([0x06, 82]);
    assert.equal(hr.status().state, 'connected');

    // 0.2.20: the watch app stops sending but keeps the link: at 20 s the watchdog re-subscribes once, at 60 s it reconnects
    await c.advance(20000);
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 1, 'notifications switched on again first');
    assert.equal(hr.status().state, 'connected', 'still holding the link');
    await c.advance(40000);
    assert.equal(hr.status().state, 'reconnecting');
    assert.match(hr.status().error, /No heart rate for 60 s although the link was held: the watch app may have stopped broadcasting/);
    assert.equal(c.pending()[0], 1000, 'a good reading reset the schedule');

    // the helper process itself stops
    await c.advance(1000);
    await tick();
    const before = sim.spawned;
    sim.proc.emit('exit', 1);
    assert.equal(hr.status().state, 'reconnecting');
    await c.advance(2000);
    await tick();
    assert.equal(sim.spawned, before + 1, 'the helper is started again');
    hr.close();
});

// ── 0.2.20: a pause is not a drop ──
async function connectedReader(extra = {}) {
    const sim = fakeHelper();
    const c = clock();
    const r = reader(sim, c, { relocateMs: 0, ...extra });
    r.hr.choose({ address: 'C0FFEE123456', name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' });
    await tick(); await tick(); await tick();
    for (const b of [80, 81, 82]) { sim.notify([0x06, b]); await c.advance(1000); }
    return { sim, c, ...r };
}

test('pause (0.2.20): 25 s without a reading on a held link (session active) is not a drop', async () => {
    const { sim, c, hr, lines, states } = await connectedReader();
    assert.equal(hr.status().state, 'connected');
    const connects = sim.sent.filter((m) => m.op === 'connect').length;
    const statesBefore = states.length;
    // the last reading came 1 s ago (connectedReader)
    await c.advance(3000);
    assert.equal(hr.status().holding, false, 'under 5 s the reading is still current');
    await c.advance(15000);
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 0, 'no re-subscribe before 20 s');
    assert.equal(hr.status().holding, true, 'held, so the panel and overlay keep it');
    await c.advance(1000);
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 1, 'one re-subscribe at 20 s');
    assert.ok(lines.some((l) => l.startsWith('[heart] switching heart-rate notifications on again') && l.includes('"session":"active"')));
    await c.advance(5000);   // 25 s of silence: the watch sends again
    assert.equal(hr.status().state, 'connected', 'the link was never given up');
    assert.equal(hr.status().bpm, 81, 'the last reading is held (smoothed 80, 81, 82)');
    assert.equal(hr.status().holding, true);
    sim.notify([0x06, 84]);
    assert.equal(count(lines, '[heart] link lost'), 0, "no 'link lost'");
    assert.equal(count(lines, '[heart] reconnecting'), 0, 'no reconnect scheduled');
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, connects, 'no new connect');
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 1, 'only once per pause');
    assert.deepEqual(states.slice(statesBefore).filter((s) => s !== 'connected'), [], 'the state never left connected');
    assert.ok(lines.some((l) => l.startsWith('[heart] readings back after 25 s (the link was held)')), 'the pause is logged once');
    assert.equal(hr.status().holding, false);
    // a second pause starts its own count: one more re-subscribe, still no drop
    await c.advance(30000);
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 2);
    sim.notify([0x06, 85]);
    assert.equal(count(lines, '[heart] link lost'), 0);
    hr.close();
});

test('pause (0.2.20): a real disconnect still reconnects at once; 70 s of silence on a held link is a drop at 60 s', async () => {
    const { sim, c, hr, lines } = await connectedReader();
    // the session closes (what studio.log showed at 01:17:31Z): no waiting for the watchdog
    sim.out({ type: 'log', message: 'session closed at 2026-11-22T01:17:31.827Z' });
    sim.out({ type: 'link', address: 'C0FFEE123456', connected: false, why: 'connection_status', at: '2026-11-22T01:17:31.835Z', session: 'closed' });
    assert.equal(hr.status().state, 'reconnecting');
    assert.match(hr.status().error, /The watch disconnected/);
    assert.equal(hr.status().holding, true, 'the last reading is held while it reconnects');
    assert.equal(c.pending()[0], 1000, 'reconnect after 1 s');
    await c.advance(1000);
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, 2, 'reconnected');
    sim.notify([0x06, 90]);
    assert.equal(hr.status().state, 'connected');

    // now the watch goes silent and stays silent, the link held
    const lostBefore = count(lines, '[heart] link lost');
    await c.advance(59000);
    assert.equal(hr.status().state, 'connected', 'held until 60 s');
    assert.equal(count(lines, '[heart] link lost'), lostBefore);
    assert.equal(hr.status().holding, true, 'and the reading with it');
    await c.advance(1000);
    assert.equal(hr.status().state, 'reconnecting', 'given up at 60 s');
    assert.equal(count(lines, '[heart] link lost'), lostBefore + 1);
    assert.ok(lines.some((l) => l.startsWith('[heart] link lost') && l.includes('"lastReadingMsAgo":60000') && l.includes('No heart rate for 60 s')));
    await c.advance(10000);   // 70 s
    assert.equal(hr.status().holding, false, 'after 60 s nothing is held');
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, 3, 'and it reconnected');
    hr.close();
});

test('pause (0.2.20): a watch app that stopped broadcasting is named as such', async () => {
    const { sim, c, hr, lines } = await connectedReader({ relocateMs: 30000 });
    sim.connectOk = false;
    sim.failCode = 'unreachable';     // Windows knows the watch, its heart-rate service does not answer
    sim.scanDevices = [];             // and nobody nearby broadcasts heart rate
    sim.out({ type: 'link', address: 'C0FFEE123456', connected: false, why: 'connection_status', session: 'closed' });
    await c.advance(1000);
    for (let i = 0; i < 8; i++) await tick();
    const st = hr.status();
    assert.equal(st.state, 'reconnecting');
    assert.equal(st.notBroadcasting, true);
    assert.match(st.error, /heart-rate app on the watch \(Heart for Bluetooth\) is not broadcasting/);
    assert.equal(count(lines, '[heart] the watch app is not broadcasting heart rate'), 1);
    await c.advance(2000); await c.advance(3000);
    assert.equal(count(lines, '[heart] the watch app is not broadcasting heart rate'), 1, 'once per outage');
    assert.match(hr.status().error, /is not broadcasting/, 'later retries keep saying so');
    sim.connectOk = true;
    await c.advance(10000);
    for (let i = 0; i < 4; i++) await tick();
    assert.equal(hr.status().notBroadcasting, false, 'the service answers again');
    sim.notify([0x06, 77]);
    assert.equal(hr.status().state, 'connected');
    hr.close();
    // a watch Windows cannot find at all (out of range, Bluetooth off on it) is not called "not broadcasting"
    const b = await connectedReader({ relocateMs: 30000 });
    b.sim.connectOk = false;
    b.sim.scanDevices = [];
    b.sim.out({ type: 'link', address: 'C0FFEE123456', connected: false, why: 'connection_status', session: 'closed' });
    await b.c.advance(1000);
    for (let i = 0; i < 8; i++) await tick();
    assert.equal(b.hr.status().notBroadcasting, false);
    assert.match(b.hr.status().error, /not found/i);
    b.hr.close();
});

test('reconnect (0.2.20): during the backoff it connects at once, keeps the device and starts the steps again', async () => {
    const { sim, c, hr, settings, lines } = await connectedReader({ relocateMs: 30000 });
    sim.connectOk = false;
    sim.out({ type: 'link', address: 'C0FFEE123456', connected: false, why: 'connection_status', session: 'closed' });
    for (let i = 0; i < 3; i++) { await c.advance(c.pending()[0]); for (let k = 0; k < 6; k++) await tick(); }
    assert.equal(hr.status().state, 'reconnecting');
    assert.ok(c.pending()[0] >= 3000, 'well into the backoff');
    const connects = sim.sent.filter((m) => m.op === 'connect').length;
    const scans = sim.sent.filter((m) => m.op === 'scan').length;
    sim.connectOk = true;
    const r = await hr.reconnect();
    assert.deepEqual([r.ok, r.state], [true, 'connected'], 'connected straight away (last reading under 20 s old)');
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, connects + 1, 'one connect, now, not after the wait');
    assert.equal(sim.sent.at(-1).address, 'C0FFEE123456', 'to the saved watch');
    assert.deepEqual(settings.device, { address: 'C0FFEE123456', name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' }, 'the device is kept');
    assert.ok(lines.some((l) => l.startsWith('[heart] reconnect asked for in the panel')));
    await c.advance(60000);
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, connects + 1, 'the old retry timer was cancelled');
    // a failing Reconnect: the relocate scan may run at once, and the steps start again at 1 s
    sim.connectOk = false;
    sim.out({ type: 'link', address: 'C0FFEE123456', connected: false, why: 'connection_status', session: 'closed' });
    const r2 = await hr.reconnect();
    for (let k = 0; k < 6; k++) await tick();
    assert.equal(r2.ok, false);
    assert.ok(sim.sent.filter((m) => m.op === 'scan').length > scans, 'relocate scan without waiting relocateMs');
    assert.equal(c.pending()[0], 1000, 'backoff from the first step');
    // the helper had stopped: Reconnect starts it again
    const spawned = sim.spawned;
    sim.proc.emit('exit', 1);
    sim.connectOk = true;
    await hr.reconnect();
    assert.equal(sim.spawned, spawned + 1);
    hr.close();
    // nothing saved: refused
    const none = reader(fakeHelper(), clock());
    await assert.rejects(none.hr.reconnect(), (e) => e.code === 'no_device');
});

test('reader: off, forget, and a device without a valid address', async () => {
    const sim = fakeHelper();
    const c = clock();
    const { hr, settings } = reader(sim, c);
    settings.enabled = false;
    settings.device = { address: 'C0FFEE123456', name: 'Watch' };
    hr.start();
    assert.equal(hr.status().state, 'off');
    assert.equal(sim.spawned, 0, 'nothing starts while heart rate is off');
    settings.enabled = true;
    hr.start();
    await tick(); await tick();
    assert.equal(hr.status().state, 'waiting');
    hr.forget();
    await tick();
    assert.equal(settings.device, null);
    assert.equal(hr.status().state, 'idle');
    assert.equal(c.pending().length, 0, 'no retry left behind');
    assert.ok(sim.sent.some((m) => m.op === 'disconnect'));
    assert.throws(() => hr.choose({ address: 'nope' }), /Pick a device/);
    hr.close();
});

// 0.2.25: studio.log 2026-11-24 04:43:47-49Z: Forget was pressed while a connect to the watch's new address was running;
// the answer then read the cleared device (TypeError, logged as "connect failed {}") and a dead retry was scheduled
test('0.2.25: forget while a connect is running (answer ok or failed): dropped quietly, no retry, stays idle', async () => {
    for (const ok of [true, false]) {
        const sim = fakeHelper();
        sim.hold = true;
        const c = clock();
        const { hr, settings, lines } = reader(sim, c);
        hr.choose({ address: 'C0FFEE123456', name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' });
        for (let k = 0; k < 4; k++) await tick();
        assert.equal(sim.held.length, 1, 'the connect is waiting for its answer');
        hr.forget();
        sim.held.shift()(ok);
        for (let k = 0; k < 6; k++) await tick();
        assert.equal(settings.device, null);
        assert.equal(hr.status().state, 'idle', `still idle after a late ${ok ? 'success' : 'failure'}`);
        assert.equal(count(lines, '[heart] connect failed'), 0, 'no empty "connect failed {}"');
        assert.equal(count(lines, '[heart] reconnecting'), 0, 'no retry scheduled once stopped');
        assert.equal(count(lines, '[heart] connect dropped'), 1);
        assert.equal(c.pending().length, 0, 'no timer left behind');
        await c.advance(60000);
        assert.equal(sim.sent.filter((m) => m.op === 'connect').length, 1, 'nothing tried again');
        hr.close();
    }
});

test('0.2.25: a watch chosen while an older connect is running is connected as soon as that one ends', async () => {
    const sim = fakeHelper();
    sim.hold = true;
    const c = clock();
    const { hr, settings, lines } = reader(sim, c);
    hr.choose({ address: 'C0FFEE123456', name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' });
    for (let k = 0; k < 4; k++) await tick();
    hr.choose({ address: '6ACBEB0EB72F', name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' });
    for (let k = 0; k < 4; k++) await tick();
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, 1, 'the new watch waits for the running connect');
    sim.hold = false;
    sim.held.shift()(false);                       // the old address fails late
    for (let k = 0; k < 8; k++) await tick();
    const connects = sim.sent.filter((m) => m.op === 'connect');
    assert.equal(connects.length, 2);
    assert.equal(connects[1].address, '6ACBEB0EB72F', 'then the new watch at once, not after a retry wait');
    assert.equal(hr.status().state, 'waiting');
    assert.equal(hr.status().device.address, '6ACBEB0EB72F');
    assert.equal(settings.device.address, '6ACBEB0EB72F', 'the late failure did not move or clear the new choice');
    assert.equal(count(lines, '[heart] connect failed'), 0);
    hr.close();
});

test('0.2.25: the relocate scan may run every 10 s by default (was 30 s)', async () => {
    const sim = fakeHelper();
    sim.connectOk = false;
    sim.scanDevices = [];
    const c = clock();
    const { hr } = reader(sim, c);   // no relocateMs: the default
    hr.choose({ address: 'C0FFEE123456', name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' });
    for (let k = 0; k < 6; k++) await tick();
    assert.equal(sim.sent.filter((m) => m.op === 'scan').length, 1, 'first failed connect: one scan');
    for (let i = 0; i < 4; i++) { await c.advance(c.pending()[0]); for (let k = 0; k < 6; k++) await tick(); }   // 1+2+3+5 = 11 s
    assert.equal(sim.sent.filter((m) => m.op === 'scan').length, 2, 'a second scan once 10 s have passed');
    hr.close();
});

// ── the sender ──
test('sender: at most once a second, the same value only every 3 s', async () => {
    const c = clock();
    const sent = [];
    const s = createSender({ send: (r) => sent.push([c.now(), r.bpm]), now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
    const t0 = c.now();
    s.push({ bpm: 80 });
    await c.advance(200); s.push({ bpm: 81 });
    await c.advance(200); s.push({ bpm: 82 });
    await c.advance(1000);
    assert.deepEqual(sent.map(([t, b]) => [t - t0, b]), [[0, 80], [1000, 82]], 'the newest value goes out when the second is up');
    for (let i = 0; i < 7; i++) { s.push({ bpm: 82 }); await c.advance(1000); }
    assert.deepEqual(sent.slice(2).map(([t, b]) => [t - t0, b]), [[4400, 82], [7400, 82]], 'a steady value every 3 s');
    s.push({ bpm: 'x' });
    s.close();
});

// ── wiring ──
test('wiring: main process, preload, window, help text, build and packaging', () => {
    const main = read('src/main/main.js');
    assert.match(main, /createHeartRate\(\{/);
    assert.match(main, /heart-ble-helper\.exe'\)\.replace\(`app\.asar\$\{path\.sep\}`, `app\.asar\.unpacked\$\{path\.sep\}`\)/);
    assert.match(main, /engine\.request\('heart\.rate', \{ bpm: r\.bpm/);
    assert.match(main, /config\.get\(\)\.heart\?\.share === false/, 'nothing is sent when sharing is off');
    assert.match(main, /heart\?\.close\(\)/, 'the helper stops on quit');
    for (const ch of ['heart:scan', 'heart:probe', 'heart:choose', 'heart:forget', 'heart:reconnect', 'heart:settings']) assert.match(main, new RegExp(`handle\\('${ch}'`));
    const pre = read('src/preload/preload.js');
    for (const ch of ['heart:scan', 'heart:probe', 'heart:choose', 'heart:forget', 'heart:reconnect', 'heart:settings']) assert.ok(pre.includes(`'${ch}'`), ch);
    assert.match(pre, /'heart'[,\]]/, 'the heart push');
    const { DEFAULTS } = require('../src/main/config');
    assert.deepEqual(DEFAULTS.heart, { enabled: false, device: null, share: true });
    const html = read('src/renderer/index.html');
    assert.match(html, /data-tab="heart">Heart rate</);
    for (const id of ['heart-bpm', 'heart-spark', 'heart-scan', 'heart-forget', 'heart-reconnect', 'heart-enabled', 'heart-share', 'heart-all', 'heart-table']) assert.ok(html.includes(`id="${id}"`), id);
    assert.match(html, /Heart for Bluetooth/);
    assert.match(html, /120 seconds/);
    assert.doesNotMatch(html + read('src/renderer/app.js'), /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2764}]/u, 'no emoji');
    assert.doesNotMatch(read('src/renderer/app.js'), /innerHTML/);
    const pkg = JSON.parse(read('package.json'));
    assert.ok(pkg.build.asarUnpack.includes('src/ble/**/*'), 'the helper is unpacked next to app.asar');
    if (!SOURCE_ONLY) assert.ok(fs.existsSync(path.join(root, 'src/ble/heart-ble-helper.exe')), 'the built helper ships');
    const cs = read('src/ble/heart-ble-helper.cs');
    assert.match(cs, /FromShortId\(0x180D\)/);
    assert.match(cs, /FromShortId\(0x2A37\)/);
    assert.doesNotMatch(cs, /System\.Net|HttpClient|WebClient|Windows\.Networking/, 'the helper has no network code');
    assert.match(read('scripts/build-ble-helper.ps1'), /'heart-ble-helper'/);
});
