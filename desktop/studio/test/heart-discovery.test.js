'use strict';
/*
 * Studio 0.2.17 heart-rate discovery (src/main/heart-rate.js) against a fake heart-ble-helper.exe (test/mocks/heart-helper-mock.js).
 *   parsing     advertiser fields from the helper, including an older helper's { address, name, rssi, hr }
 *   candidates  which devices count as heart rate, which could be a watch, and the order they are shown in
 *   probing     which devices a deep scan checks, and what a probe reports
 *   relocation  following the watch to a new random address (Heart for Bluetooth takes one on every app start)
 *   logging     every scan and probe writes a [heart] line with what was heard
 *   helper      the C# helper never pairs outside connect, and has the new ops
 * The advertisers below are shaped after a real 15 s scan on the owner's PC (2026-11-21): Govee lights, Apple beacons,
 * a Samsung TV, unnamed Samsung advertisers and the paired Galaxy Watch8 Classic.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalizeDevice, classify, pickProbeTargets, pickRelocation, logLine, createHeartRate } = require('../src/main/heart-rate');
const { fakeHeartHelper, adv } = require('./mocks/heart-helper-mock');

const tick = () => new Promise((r) => setImmediate(r));
const ticks = async (n = 8) => { for (let i = 0; i < n; i++) await tick(); };
const full = (o, paired) => { const d = normalizeDevice(o); return { ...d, ...classify(d, paired) }; };

const ROOM = [
    adv({ address: 'D63932370941', name: 'Govee_H6054_0941', rssi: -42, rssiMax: -42, scanResponse: true, manufacturers: [{ id: 0x8803, hex: 'ec00' }] }),
    adv({ address: '6B9AB1BDBCD5', rssi: -79, rssiMax: -79, manufacturers: [{ id: 0x004c, hex: '1005' }] }),
    adv({ address: '5D269A96E85B', rssi: -78, rssiMax: -78, connectable: false, manufacturers: [{ id: 0x004c, hex: '1219' }] }),
    adv({ address: '7C64563466D5', addressType: 'public', name: '[TV] Samsung Q9 Series (75)', rssi: -93, rssiMax: -93, manufacturers: [{ id: 0x0075, hex: '4204' }] }),
    adv({ address: '04CB0176389F', addressType: 'public', rssi: -95, rssiMax: -95, manufacturers: [{ id: 0x0075, hex: '0201' }] }),
    adv({ address: '2015DE42CDFD', addressType: 'public', rssi: -88, rssiMax: -88, connectable: false, manufacturers: [{ id: 0x0075, hex: '0100' }] }),
    adv({ address: '229A5D029AFD', rssi: -84, rssiMax: -84, serviceData: [{ uuid: 'FCF1', hex: '00' }] }),
    adv({ address: '000CBF258BB5', addressType: 'public', name: 'XT685 Treadmill', rssi: -86, rssiMax: -86 }),
];
const WATCH = adv({ address: '5A24D95EF677', name: 'Galaxy Watch8 Classic (6QNT)', rssi: -61, rssiMax: -58, uuids: ['180D'], hrIn: 'adv', hr: true, manufacturers: [{ id: 0x0075, hex: '0001' }] });
const PAIRED = {
    le: [{ address: '46BC465019E5', addressType: 'random', name: 'Galaxy Watch8 Classic (6QNT)', connected: false, hr: true, status: 'cached' },
        { address: 'A88C3E2DE1DD', addressType: 'public', name: 'Xbox Wireless Controller', connected: false, hr: false, status: 'not_checked' }],
    classic: [{ address: '3C318A7FD416', name: 'Galaxy Watch8 Classic (6QNT)', connected: false }],
};

function make(sim, extra = {}) {
    const lines = [];
    const settings = { enabled: true, device: null, share: true };
    const hr = createHeartRate({
        helperPath: 'heart-ble-helper.exe', spawnImpl: sim.spawn, getSettings: () => settings, saveDevice: (d) => { settings.device = d; },
        logger: { info: (m, meta) => lines.push(`${m} ${meta === undefined ? '' : JSON.stringify(meta)}`), warn: (m) => lines.push(m) }, ...extra,
    });
    return { hr, lines, settings };
}

// ── parsing ──
test('normalizeDevice: helper fields, an older helper, and junk', () => {
    const d = normalizeDevice({ address: '5a:24:d9:5e:f6:77', name: 'W', rssi: -60, rssiMax: -55, uuids: ['0000180d-0000-1000-8000-00805f9b34fb', '3E1D50CD-7E3E-427D-8E1C-B78AA87FE624'],
        manufacturers: [{ id: 117, hex: '00-01 ZZ' }], serviceData: [{ uuid: '0000fcf1-0000-1000-8000-00805f9b34fb', hex: 'ab' }], hrIn: 'scan_response', connectable: true, addressType: 'random' });
    assert.equal(d.address, '5A24D95EF677');
    assert.deepEqual(d.uuids, ['180D', '3e1d50cd-7e3e-427d-8e1c-b78aa87fe624'], '128-bit UUIDs in lower case (the log filter hides ABCD-EFGH shapes)');
    assert.deepEqual(d.manufacturers, [{ id: 117, hex: '0001' }], 'hex is cleaned');
    assert.deepEqual(d.serviceData, [{ uuid: 'FCF1', hex: 'ab' }]);
    assert.equal(d.hrIn, 'scan_response');
    assert.equal(d.rssiMax, -55);
    const old = normalizeDevice({ address: 'C0FFEE123456', name: 'Strap', rssi: -70, hr: true });
    assert.deepEqual([old.hrIn, old.connectable, old.rssiMax, old.manufacturers.length], ['adv', true, -70, 0], 'a 0.2.16 helper still works');
    const odd = normalizeDevice({ address: 'zz-zz', name: 42, rssi: 'x', uuids: 'x', manufacturers: [{ id: 'x' }, null], hrIn: 'other', addressType: 'weird' });
    assert.deepEqual([odd.address, odd.name, odd.rssi, odd.uuids, odd.manufacturers, odd.hrIn, odd.addressType], ['', '42', null, [], [], null, null]);
    assert.equal(normalizeDevice({ address: 'AABBCCDDEEFF', uuids: ['180d'] }).hrIn, 'adv', '0x180D in the list counts even without hrIn');
});

// ── candidates ──
test('classify: heart rate wherever it is advertised, Samsung, watch names, unnamed devices, beacons', () => {
    for (const where of ['adv', 'scan_response', 'service_data']) {
        const c = full(adv({ address: '111111111111', hrIn: where }));
        assert.equal(c.hr, true, where);
        assert.ok(c.reasons.includes('hr_service'));
        assert.ok(c.score >= 1000);
    }
    const samsung = full(ROOM[4]);
    assert.deepEqual([samsung.hr, samsung.candidate], [false, true]);
    assert.deepEqual(samsung.reasons, ['samsung', 'unnamed']);
    const tv = full(ROOM[3]);
    assert.equal(tv.candidate, false, 'a Samsung TV is not a watch');
    assert.ok(tv.reasons.includes('samsung'));
    assert.equal(full(ROOM[1]).candidate, false, 'an unnamed Apple beacon is not a watch');
    assert.equal(full(ROOM[0]).candidate, false, 'a named light');
    assert.equal(full(ROOM[7]).candidate, false, 'a named treadmill without heart rate');
    const unnamed = full(ROOM[6]);
    assert.deepEqual(unnamed.reasons, ['unnamed']);
    assert.equal(unnamed.candidate, true);
    const watch = full(adv({ address: '222222222222', name: 'Galaxy Watch8 Classic (6QNT)' }));
    assert.deepEqual(watch.reasons, ['watch_name']);
    for (const n of ['Polar H10 1234', 'HRM-Pro:123', 'TICKR 0A1B', 'Forerunner 265', 'Pixel Watch 3', 'HR Sensor']) assert.ok(full(adv({ name: n })).reasons.includes('watch_name'), n);
    for (const n of ["Death's Beats Studio Buds +", 'Govee_H6076_5162', 'Echo Dot-27U', 'SHIELD Android TV']) assert.ok(!full(adv({ name: n })).reasons.includes('watch_name'), n);
    const paired = full(adv({ address: '46BC465019E5', name: 'Galaxy Watch8 Classic (6QNT)' }), new Set(['46BC465019E5']));
    assert.equal(paired.hr, true, 'Windows has seen 0x180D on a paired device');
    assert.ok(paired.reasons.includes('paired_hr'));
    const gatt = full({ address: '333333333333', hrIn: 'gatt' });
    assert.deepEqual([gatt.hr, gatt.reasons[0]], [true, 'gatt_hr']);
    // order: heart rate, then a watch name, then Samsung, then unnamed; signal breaks ties
    const order = [full(ROOM[6]), full(ROOM[4]), full(adv({ address: '222222222222', name: 'Galaxy Watch8 Classic' })), full(WATCH), full(ROOM[0])]
        .sort((a, b) => b.score - a.score).map((d) => d.address);
    assert.deepEqual(order, ['5A24D95EF677', '222222222222', '04CB0176389F', '229A5D029AFD', 'D63932370941']);
});

test('pickProbeTargets: connectable candidates without heart rate, best first, at most the limit', () => {
    const devs = [...ROOM, WATCH].map((o) => full(o));
    const t = pickProbeTargets(devs, 8).map((d) => d.address);
    assert.deepEqual(t, ['04CB0176389F', '229A5D029AFD'], 'not the watch (already heart rate), not lights, beacons, the TV or non-connectable devices');
    const many = Array.from({ length: 12 }, (_, i) => full(adv({ address: `0000000000${String(i).padStart(2, '0')}`, rssi: -60 - i, rssiMax: -60 - i })));
    const picked = pickProbeTargets(many, 8);
    assert.equal(picked.length, 8);
    assert.equal(picked[0].address, '000000000000', 'strongest first');
    assert.deepEqual(pickProbeTargets(many, 0), []);
});

test('pickRelocation: the same name at a new address, or the only unnamed heart-rate advertiser', () => {
    const saved = { address: '5A24D95EF677', name: 'Galaxy Watch8 Classic (6QNT)' };
    const moved = full({ ...WATCH, address: '6F00AA11BB22' });
    assert.equal(pickRelocation([moved, ...ROOM.map((o) => full(o))], saved).address, '6F00AA11BB22');
    assert.equal(pickRelocation([full(WATCH)], saved), null, 'still at the saved address: nothing to follow');
    const strap = full(adv({ address: '777777777777', name: 'Polar H10', hrIn: 'adv' }));
    assert.equal(pickRelocation([strap], saved), null, 'a different named heart-rate device is never taken');
    const anon = full(adv({ address: '888888888888', hrIn: 'adv' }));
    assert.equal(pickRelocation([anon], saved).address, '888888888888', 'the only heart-rate advertiser, unnamed');
    assert.equal(pickRelocation([anon, full(adv({ address: '999999999999', hrIn: 'adv' }))], saved), null, 'two unnamed ones: not guessed');
    assert.equal(pickRelocation([anon], null), null);
});

test('logLine: one compact line per device', () => {
    const l = logLine({ ...full(WATCH), probe: { status: 'success', hr: true } });
    const { redact } = require('../src/main/logger');
    const u = logLine(full(adv({ uuids: ['3E1D50CD-7E3E-427D-8E1C-B78AA87FE624'] })));
    assert.equal(redact(u), u, 'nothing in a device line looks like a pairing code to the log filter');
    assert.equal(l, '5A24D95EF677 random "Galaxy Watch8 Classic (6QNT)" -58dBm C-- uuids=180D mfr=0x0075 hr=adv why=hr_service+samsung+watch_name probe=success+hr');
});

// ── discover / probe through the fake helper ──
test('discover: every advertiser, heart rate first, the paired watch included, one [heart] log line', async () => {
    const sim = fakeHeartHelper({ advertisers: [...ROOM, WATCH], paired: PAIRED });
    const { hr, lines } = make(sim);
    const r = await hr.discover({});
    assert.equal(r.devices[0].address, '5A24D95EF677', 'the advertising watch first');
    const pw = r.devices.find((d) => d.address === '46BC465019E5');
    assert.ok(pw, 'the paired watch Windows has seen heart rate on is listed even when not heard');
    assert.deepEqual([pw.source, pw.hr, pw.paired, pw.rssi], ['paired', true, true, null]);
    assert.ok(!r.devices.some((d) => d.address === 'A88C3E2DE1DD'), 'a paired controller that was not heard is left out');
    assert.equal(r.devices.length, ROOM.length + 2);
    assert.deepEqual(r.paired.classic, [{ address: '3C318A7FD416', name: 'Galaxy Watch8 Classic (6QNT)', connected: false }]);
    assert.deepEqual([r.summary.heard, r.summary.hr, r.summary.probed], [ROOM.length + 1, 2, 0]);
    assert.ok(!sim.sent.some((m) => m.op === 'probe'), 'a plain scan probes nothing');
    const scanLog = lines.find((l) => l.startsWith('[heart] scan: heard 9, advertising heart rate 1, paired with heart rate 1, candidates'));
    assert.ok(scanLog, lines.join('\n'));
    for (const s of ['04CB0176389F public', 'mfr=0x0075', 'LE 46BC465019E5', 'classic 3C318A7FD416', '[TV] Samsung Q9 Series (75)']) assert.ok(scanLog.includes(s), s);
    // scan() keeps the 0.2.14 shape: heart-rate devices, or all of them
    assert.deepEqual((await hr.scan({})).map((d) => d.address), ['5A24D95EF677', '46BC465019E5']);
    assert.equal((await hr.scan({ all: true })).length, ROOM.length + 2);
    hr.close();
});

test('discover deep: checks the likely ones, finds heart rate over GATT, logs each probe', async () => {
    const sim = fakeHeartHelper({ advertisers: ROOM, paired: { le: [], classic: [] }, gatt: { '04CB0176389F': ['1800', '1801', '180D', '180F'], D63932370941: ['1800'] } });
    const { hr, lines } = make(sim);
    const r = await hr.discover({ deep: true });
    const probed = sim.sent.filter((m) => m.op === 'probe').map((m) => m.address);
    assert.deepEqual(probed, ['04CB0176389F', '229A5D029AFD'], 'only candidates; the light the probe could reach was never a candidate');
    assert.equal(sim.sent.find((m) => m.op === 'probe').addressType, 'public', 'the address type from the scan is passed on');
    const found = r.devices[0];
    assert.deepEqual([found.address, found.hr, found.hrIn, found.probe.measurement], ['04CB0176389F', true, 'gatt', true]);
    assert.equal(r.devices.find((d) => d.address === '229A5D029AFD').probe.status, 'unreachable');
    assert.deepEqual([r.summary.probed, r.summary.probedHr], [2, 1]);
    assert.ok(lines.some((l) => l.startsWith('[heart] probe 04CB0176389F: success, heart rate found (deep scan)')));
    assert.ok(lines.some((l) => l.startsWith('[heart] probe 229A5D029AFD: unreachable')));
    assert.ok(lines.some((l) => l.includes('checked 2, heart rate found 1') && l.includes('04CB0176389F success HR [1800,1801,180D,180F]')));
    assert.deepEqual([...new Set(sim.sent.map((m) => m.op))].sort(), ['paired', 'probe', 'scan'], 'discovery never connects, pairs or disconnects');
    assert.equal((await hr.discover({ deep: true, probeLimit: 1 })).probes.length, 1, 'probeLimit');
    hr.close();
});

test('probe: one device, its services, and errors', async () => {
    const sim = fakeHeartHelper({ gatt: { '5A24D95EF677': ['1800', '1801', '180D'] } });
    const { hr, lines } = make(sim);
    const p = await hr.probe({ address: '5a:24:d9:5e:f6:77', addressType: 'random' });
    assert.deepEqual([p.address, p.reachable, p.hr, p.measurement, p.services], ['5A24D95EF677', true, true, true, ['1800', '1801', '180D']]);
    assert.deepEqual(sim.sent.at(-1), { id: sim.sent.at(-1).id, op: 'probe', address: '5A24D95EF677', ms: 6000, addressType: 'random' });
    assert.ok(lines.some((l) => l.startsWith('[heart] probe 5A24D95EF677: success, heart rate found')));
    const q = await hr.probe({ address: '0CF0027E6582', addressType: 'bogus' });
    assert.deepEqual([q.reachable, q.status], [false, 'unreachable']);
    assert.equal(sim.sent.at(-1).addressType, undefined, 'an unknown address type is not passed on');
    await assert.rejects(hr.probe({ address: 'x' }), /Pick a device/);
    hr.close();
});

// ── relocation ──
test('reader: the watch app restarted with a new address, Studio follows it by name and saves it', async () => {
    const moved = { ...WATCH, address: '6F00AA11BB22' };
    const sim = fakeHeartHelper({ advertisers: [moved, ...ROOM], connectable: new Set(['6F00AA11BB22']) });
    let t = 1_000_000;
    const { hr, lines, settings } = make(sim, { now: () => t, relocateMs: 30000 });
    hr.choose({ address: '5A24D95EF677', name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' });
    await ticks(12);
    const connects = sim.sent.filter((m) => m.op === 'connect').map((m) => m.address);
    assert.deepEqual(connects, ['5A24D95EF677', '6F00AA11BB22'], 'the old address, a short scan, then the new one');
    assert.equal(sim.sent.find((m) => m.op === 'connect').addressType, 'random');
    assert.deepEqual(settings.device, { address: '6F00AA11BB22', name: 'Galaxy Watch8 Classic (6QNT)', addressType: 'random' });
    assert.equal(hr.status().state, 'waiting');
    assert.equal(hr.status().device.address, '6F00AA11BB22');
    sim.out({ type: 'hr', address: '6F00AA11BB22', hex: '0648' });
    assert.equal(hr.status().bpm, 72, 'readings from the new address are used');
    assert.ok(lines.some((l) => l.startsWith('[heart] the watch moved to a new address')));
    assert.ok(lines.some((l) => l.startsWith('[heart] relocate scan') && l.includes('"movedTo":"6F00AA11BB22"')));
    hr.close();
});

test('reader: no relocation when nothing matches, and at most one relocation scan per relocateMs', async () => {
    const sim = fakeHeartHelper({ advertisers: [adv({ address: '777777777777', name: 'Polar H10', hrIn: 'adv' }), ...ROOM], connectable: new Set() });
    let t = 1_000_000;
    const timers = [];
    const { hr, settings } = make(sim, { now: () => t, relocateMs: 30000, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} });
    hr.choose({ address: '5A24D95EF677', name: 'Galaxy Watch8 Classic (6QNT)' });
    await ticks(12);
    assert.equal(sim.sent.filter((m) => m.op === 'scan').length, 1);
    assert.equal(settings.device.address, '5A24D95EF677', 'a different strap is never adopted');
    assert.equal(hr.status().state, 'reconnecting');
    // the retry 1 s later (0.2.19 schedule): still inside relocateMs, so no second scan
    t += 1000;
    timers.filter((x) => x.ms === 1000).at(-1).fn();
    await ticks(12);
    assert.equal(sim.sent.filter((m) => m.op === 'connect').length, 2);
    assert.equal(sim.sent.filter((m) => m.op === 'scan').length, 1, 'throttled');
    hr.close();
});

// ── the helper source and the window ──
test('helper and window: new ops, no pairing outside connect, Check this device, guidance, log tag', () => {
    const root = path.join(__dirname, '..');
    const cs = fs.readFileSync(path.join(root, 'src/ble/heart-ble-helper.cs'), 'utf8');
    for (const s of ['op == "probe"', 'op == "paired"', 'GetDeviceSelectorFromPairingState(true)', 'GetGattServicesAsync(BluetoothCacheMode.Uncached)',
        'FromBluetoothAddressAsync(address, BluetoothAddressType.Random)', 'ManufacturerData', 'DataSections', 'BluetoothLEAdvertisementType.ScanResponse']) assert.ok(cs.includes(s), s);
    // pairing lives only in HrServices, which only Connect calls
    const pairAt = cs.indexOf('PairAsync');
    assert.ok(pairAt > cs.indexOf('static async Task<GattDeviceServicesResult> HrServices') && pairAt < cs.indexOf('static async Task<Dictionary<string, object>> Connect('));
    assert.equal(cs.split('HrServices(dev)').length - 1, 1, 'HrServices is called once, from Connect');
    assert.equal((cs.match(/PairAsync/g) || []).length, 1);
    assert.doesNotMatch(cs, /UnpairAsync|System\.Net|HttpClient|WebClient|Windows\.Networking/);
    const html = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
    for (const id of ['heart-deep', 'heart-found', 'heart-all']) assert.ok(html.includes(`id="${id}"`), id);
    for (const s of ['Show all nearby devices', 'Nearby devices', 'Always on', '120 seconds', 'new Bluetooth address', '[heart]']) assert.ok(html.includes(s), s);
    const app = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
    for (const s of ["call('heart:probe'", "'Check this device'", "call('heart:scan', { deep })", 'addressType: d.addressType']) assert.ok(app.includes(s), s);
    assert.doesNotMatch(app, /innerHTML/);
});
