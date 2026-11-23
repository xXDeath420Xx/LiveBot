'use strict';
/*
 * Studio 0.2.19: a steadier heart-rate link and an honest battery line (src/main/heart-rate.js, src/ble/heart-ble-helper.cs,
 * main.js, the window). A fake helper stands in for heart-ble-helper.exe; no Bluetooth adapter or watch is used.
 *   battery   a connect without the Battery Service: battery null, batteryShared false, "Not shared by this watch app"
 *   holding   the last reading stays (holding) for 60 s (0.2.20; 15 s in 0.2.19) while the link is restored, then goes
 *   events    services_changed re-subscribes; a failed re-subscribe reconnects; link changes and reasons are logged
 *   helper    bonded id first, GattSession MaintainConnection, cache first then uncached, the resubscribe op
 *   wiring    heart.link to CertiFried, the panel text and the watch guidance
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createHeartRate } = require('../src/main/heart-rate');

const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const tick = () => new Promise((r) => setImmediate(r));
const ADDR = '46BC465019E5';

function clock(start = 5_000_000) {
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
                await tick();
            }
            t = end;
            await tick();
        },
    };
}

function fake() {
    const sim = { sent: [], proc: null, resubOk: true, connectReply: { name: 'Galaxy Watch8 Classic (6QNT)', battery: null, batteryService: false, via: 'bond', cache: 'cached', session: 'active' } };
    sim.spawn = () => {
        const p = new EventEmitter();
        p.stdout = new EventEmitter();
        p.stdout.setEncoding = () => {};
        p.stdin = new EventEmitter();
        p.stdin.write = (line) => {
            const m = JSON.parse(line);
            sim.sent.push(m);
            setImmediate(() => {
                if (m.op === 'connect' && !sim.connectReply) sim.out({ id: m.id, ok: false, error: 'unreachable', message: 'unreachable' });
                else if (m.op === 'connect') { sim.out({ type: 'link', address: m.address, connected: true, why: 'connect', at: '2026-11-21T14:00:00.000Z', session: 'active' }); sim.out({ id: m.id, ok: true, ...sim.connectReply }); }
                else if (m.op === 'resubscribe') sim.out(sim.resubOk ? { id: m.id, ok: true, cache: 'uncached', session: 'active' } : { id: m.id, ok: false, error: 'unreachable', message: 'unreachable' });
                else if (m.op === 'scan') sim.out({ id: m.id, ok: true, devices: [] });
                else sim.out({ id: m.id, ok: true });
            });
            return true;
        };
        p.stdin.end = () => {};
        p.kill = () => p.emit('exit', 0);
        sim.proc = p;
        return p;
    };
    sim.out = (o) => sim.proc.stdout.emit('data', `${JSON.stringify(o)}\n`);
    sim.notify = (bpm) => sim.out({ type: 'hr', address: ADDR, hex: Buffer.from([0x06, bpm]).toString('hex') });
    return sim;
}

function reader(sim, c, opts = {}) {
    const lines = [];
    const settings = { enabled: true, device: null };
    const logger = { info: (m, meta) => lines.push(`${m} ${meta ? JSON.stringify(meta) : ''}`), warn: (m, meta) => lines.push(`${m} ${meta ? JSON.stringify(meta) : ''}`) };
    const hr = createHeartRate({
        helperPath: 'fake.exe', spawnImpl: sim.spawn, logger, getSettings: () => settings, saveDevice: (d) => { settings.device = d; },
        now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, relocateMs: 0, ...opts,
    });
    return { hr, lines, settings };
}

test('battery: a watch without the Battery Service shows no number, and says it is not shared', async () => {
    const sim = fake();
    const c = clock();
    const { hr, lines } = reader(sim, c);
    hr.choose({ address: ADDR, name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' });
    await tick(); await tick(); await tick();
    const st = hr.status();
    assert.equal(st.battery, null);
    assert.equal(st.batteryShared, false);
    const connected = lines.find((l) => l.startsWith('[heart] connected'));
    assert.ok(connected && connected.includes('"via":"bond"') && connected.includes('"cache":"cached"') && connected.includes('"session":"active"') && connected.includes('"batteryShared":false'), connected);
    // a strap that does report its battery
    sim.connectReply = { name: 'Polar H10', battery: 64, batteryService: true, via: 'address', cache: 'uncached', session: null };
    hr.choose({ address: 'C0FFEE123456', name: 'Polar H10' });
    await tick(); await tick(); await tick();
    assert.equal(hr.status().battery, 64);
    assert.equal(hr.status().batteryShared, true);
    // an impossible value from a device is never shown
    sim.connectReply = { name: 'Odd', battery: 180, batteryService: true };
    hr.choose({ address: 'C0FFEE123457', name: 'Odd' });
    await tick(); await tick(); await tick();
    assert.equal(hr.status().battery, null);
    hr.close();
});

test('holding: the last reading stays, marked, for 60 s while the link is restored (0.2.20)', async () => {
    const sim = fake();
    const c = clock();
    const { hr, lines } = reader(sim, c);
    hr.choose({ address: ADDR, name: 'Watch', addressType: 'random' });
    await tick(); await tick(); await tick();
    sim.notify(90);
    assert.equal(hr.status().state, 'connected');
    assert.equal(hr.status().holding, false, 'not holding while readings arrive');
    sim.connectReply = null;   // the next connects fail
    sim.out({ type: 'link', address: ADDR, connected: false, why: 'connection_status', at: '2026-11-21T14:00:05.000Z', session: 'closed' });
    assert.equal(hr.status().state, 'reconnecting');
    assert.equal(hr.status().holding, true);
    assert.equal(hr.status().bpm, 90, 'the last value is kept');
    assert.ok(lines.some((l) => l.startsWith('[heart] link down') && l.includes('"why":"connection_status"') && l.includes('"session":"closed"') && l.includes('"at":"2026-11-21T14:00:05.000Z"')));
    assert.ok(lines.some((l) => l.startsWith('[heart] link lost') && l.includes('The watch disconnected')));
    await c.advance(59000);
    assert.equal(hr.status().holding, true, 'still inside 60 s');
    await c.advance(1500);
    assert.equal(hr.status().holding, false, 'gone after 60 s');
    hr.close();
});

test('events: services_changed re-subscribes; a re-subscribe that fails reconnects', async () => {
    const sim = fake();
    const c = clock();
    const { hr, lines } = reader(sim, c);
    hr.choose({ address: ADDR, name: 'Watch', addressType: 'random' });
    await tick(); await tick(); await tick();
    sim.notify(80);
    sim.out({ type: 'services_changed', address: ADDR, at: '2026-11-21T14:01:00.000Z' });
    await tick(); await tick();
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 1);
    assert.equal(hr.status().state, 'connected');
    assert.ok(lines.some((l) => l.startsWith('[heart] notifications on again') && l.includes('"cache":"uncached"')));
    sim.out({ type: 'services_changed', address: 'AAAAAAAAAAAA' });
    await tick();
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 1, 'another device is ignored');
    sim.resubOk = false;
    sim.out({ type: 'services_changed', address: ADDR });
    await tick(); await tick();
    assert.equal(hr.status().state, 'reconnecting');
    assert.match(hr.status().error, /stopped answering \(unreachable\)/);
    assert.equal(c.pending()[0], 1000, 'and reconnects after 1 s');
    hr.close();
});

test('watchdog (0.2.20): connected but silent from the start re-subscribes at 20 s and reconnects at 60 s', async () => {
    const sim = fake();
    const c = clock();
    const { hr } = reader(sim, c);
    hr.choose({ address: ADDR, name: 'Watch', addressType: 'random' });
    await tick(); await tick(); await tick();
    assert.equal(hr.status().state, 'waiting');
    await c.advance(19900);
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 0);
    await c.advance(200);
    assert.equal(sim.sent.filter((m) => m.op === 'resubscribe').length, 1);
    await c.advance(39000);
    assert.equal(hr.status().state, 'waiting', 'the held link is kept until 60 s');
    await c.advance(1000);
    assert.equal(hr.status().state, 'reconnecting');
    hr.close();
});

test('helper source: bonded id, held session, cache first, resubscribe, reasons; still never pairs outside connect', () => {
    const cs = read('src/ble/heart-ble-helper.cs');
    for (const s of ['BluetoothLEDevice.FromIdAsync(id)', 'GattSession.FromDeviceIdAsync(dev.BluetoothDeviceId)', 's.MaintainConnection = true', 'SessionStatusChanged += OnSession',
        'GattServicesChanged += OnServicesChanged', 'op == "resubscribe"', '"why", "connection_status"', '"batteryService", batteryService', 'static GattDeviceService HrSvc']) assert.ok(cs.includes(s), s);
    const hrs = cs.slice(cs.indexOf('static async Task<GattDeviceServicesResult> HrServices'));
    assert.ok(hrs.indexOf('BluetoothCacheMode.Cached') < hrs.indexOf('BluetoothCacheMode.Uncached'), 'cache first, then the device');
    // no value is ever written: the only writes are notification switches (CCCD)
    assert.equal((cs.match(/WriteValue/g) || []).length, 0);
    const drop = cs.slice(cs.indexOf('static void Drop()'), cs.indexOf('static void OnMeasurement'));
    assert.ok(drop.includes('MaintainConnection = false') && drop.includes('HrSvc.Dispose()'), 'Drop lets go of everything it held');
});

test('wiring: heart.link to CertiFried, the panel battery text, the watch guidance', () => {
    const main = read('src/main/main.js');
    assert.match(main, /engine\.request\('heart\.link', \{ state: link \}/);
    assert.match(main, /onStatus: \(\) => \{ send\('heart', heartView\(\)\); pushState\(\); sendHeartLink\(\); \}/);
    assert.match(main, /\['connecting', 'reconnecting', 'waiting'\]\.includes\(st\.state\) \? 'reconnecting' : 'off'/);
    const app = read('src/renderer/app.js');
    assert.ok(app.includes("H.batteryShared === false ? 'Not shared by this watch app'"));
    const html = read('src/renderer/index.html');
    for (const s of ['If the heart rate keeps dropping', 'Always On Display', 'Power saving', '<strong>Unrestricted</strong>', 'Not shared by this watch app']) assert.ok(html.includes(s), s);
});
