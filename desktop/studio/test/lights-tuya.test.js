'use strict';
/*
 * Smart Life / Tuya lights (2026-12-31): the protocol module on its own, then the driver against a mock light on
 * 127.0.0.1 (test/mocks/tuya-mock.js, its framing and crypto written separately) for each protocol version, then the
 * cloud key import against a fake request, then the lights manager. The network guard refuses anything not on loopback.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { guardNetwork, freeUdpPort, fakeConfig, captureLogger } = require('./mocks/helpers');
const { startTuyaMock } = require('./mocks/tuya-mock');
const P = require('../src/main/lights/tuya-protocol');
const { createTuyaDriver } = require('../src/main/lights/tuya');
const { fetchTuyaLights, sign, REGIONS } = require('../src/main/lights/tuya-cloud');
const { createLights, DRIVER_NAMES } = require('../src/main/lights/index');

guardNetwork();

const DEV = 'bf0123456789abcdefgh12';
const KEY = 'k3y!Q2w#E4r%T6y^';
const FAST = { timeoutMs: 800, idleMs: 300, listenMs: 400 };
// Made-up values in the shape Tuya gives a developer project.
const ACCESS_ID = 'abcdefghij1234567890';
const ACCESS_SECRET = ['S3cret', 'S3cret', 'S3cret', 'S3cret', 'S3cret12'].join('');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------- protocol ---------- */

test('protocol: CRC32 check value, 55AA and 6699 frames survive a round trip, partial frames wait', () => {
    assert.equal(P.crc32(Buffer.from('123456789')), 0xcbf43926);
    const key = Buffer.from(KEY, 'latin1');
    const f = P.pack55aa({ seq: 7, cmd: P.CMD.DP_QUERY, payload: Buffer.from('{"a":1}') });
    assert.equal(f.readUInt32BE(0), 0x55aa);
    assert.equal(f.readUInt32BE(f.length - 4), 0xaa55);
    const half = P.readFrame(f.subarray(0, 10));
    assert.equal(half.frame, null);
    const two = P.readFrame(Buffer.concat([Buffer.from([1, 2, 3]), f, f.subarray(0, 5)]));
    assert.equal(two.frame.seq, 7);
    assert.equal(two.frame.cmd, P.CMD.DP_QUERY);
    assert.equal(two.rest.length, 5, 'the next frame\'s start is kept');
    const g = P.pack6699({ seq: 9, cmd: P.CMD.CONTROL_NEW, payload: Buffer.from('hello'), key, retcode: 0 });
    const { frame } = P.readFrame(g);
    const opened = P.openFrame(frame, { version: '3.5', key });
    assert.equal(opened.retcode, 0);
    assert.equal(opened.payload.toString(), 'hello');
    assert.throws(() => P.openFrame(frame, { version: '3.5', key: Buffer.alloc(16, 1) }), { code: 'bad_key' });
});

test('protocol: 3.3 control has the version header outside the ciphertext, queries do not', () => {
    const key = Buffer.from(KEY, 'latin1');
    const ctl = P.sealFrame({ version: '3.3', key, seq: 1, cmd: P.CMD.CONTROL, payload: { dps: { 20: true } } });
    assert.equal(ctl.subarray(16, 19).toString(), '3.3');
    const q = P.sealFrame({ version: '3.3', key, seq: 2, cmd: P.CMD.DP_QUERY, payload: { devId: DEV } });
    assert.notEqual(q.subarray(16, 19).toString(), '3.3');
    assert.equal(P.ecbDecrypt(key, q.subarray(16, q.length - 8)).toString(), JSON.stringify({ devId: DEV }));
});

test('protocol: session key is the same on both sides (3.4 ECB, 3.5 GCM) and a wrong key is caught', () => {
    const key = Buffer.from(KEY, 'latin1');
    const local = crypto.randomBytes(16);
    const remote = crypto.randomBytes(16);
    const proof = P.hmac(key, local);
    assert.deepEqual(P.checkNegotiation(Buffer.concat([remote, proof]), key, local), remote);
    assert.throws(() => P.checkNegotiation(Buffer.concat([remote, crypto.randomBytes(32)]), key, local), { code: 'bad_key' });
    const x = Buffer.alloc(16);
    for (let i = 0; i < 16; i++) x[i] = local[i] ^ remote[i];
    const c = crypto.createCipheriv('aes-128-ecb', key, null); c.setAutoPadding(false);
    assert.deepEqual(P.sessionKey('3.4', key, local, remote), Buffer.concat([c.update(x), c.final()]));
    const gcm = crypto.createCipheriv('aes-128-gcm', key, local.subarray(0, 12));
    assert.deepEqual(P.sessionKey('3.5', key, local, remote), Buffer.concat([gcm.update(x), gcm.final()]).subarray(0, 16));
});

test('protocol: bulb data points (B and A sets), colour strings, white and brightness scaling', () => {
    assert.equal(P.detectSchema({ 20: true, 21: 'white', 22: 1000 }), 'B');
    assert.equal(P.detectSchema({ 1: true, 2: 'colour', 3: 200 }), 'A');
    assert.equal(P.detectSchema({ 1: true, 2: 128, 3: 0 }), 'C');
    assert.equal(P.detectSchema({ 1: true, 9: 0 }), 'P');
    assert.equal(P.detectSchema({ 20: false }), 'P20');
    assert.deepEqual(P.dpsForState('B', { on: true, color: { r: 255, g: 0, b: 0 }, brightness: 50 }), { 20: true, 21: 'colour', 24: '000003e801f4' });
    assert.deepEqual(P.dpsForState('B', { kelvin: 6500, brightness: 100 }), { 21: 'white', 23: 1000, 22: 1000 });
    assert.deepEqual(P.dpsForState('B', { kelvin: 2000, brightness: 1 }), { 21: 'white', 23: 0, 22: 10 }, 'clamped to 2700 K and 10');
    assert.deepEqual(P.dpsForState('B', { on: false, brightness: 40 }), { 20: false }, 'off sends only power');
    // brightness on a light showing a colour keeps the colour
    assert.deepEqual(P.dpsForState('B', { brightness: 20 }, { 21: 'colour', 24: '007803e803e8' }), { 24: '007803e800c8' });
    assert.deepEqual(P.dpsForState('B', { brightness: 20 }, { 21: 'white' }), { 22: 200 });
    assert.equal(P.encodeColour('rgb8', { h: 0, s: 100, v: 100 }), 'ff00000000ffff');
    assert.deepEqual(P.decodeColour('ff00000000ffff'), { h: 0, s: 100, v: 100 });
    assert.deepEqual(P.decodeColour('007803e801f4'), { h: 120, s: 100, v: 50 });
    assert.equal(P.decodeColour('nonsense'), null);
    assert.deepEqual(P.stateFromDps('B', { 20: true, 21: 'colour', 24: '000003e801f4' }), { on: true, brightness: 50, color: { r: 255, g: 0, b: 0 }, kelvin: null });
    assert.deepEqual(P.stateFromDps('B', { 20: true, 21: 'white', 22: 1000, 23: 0 }), { on: true, brightness: 100, color: null, kelvin: 2700 });
    assert.deepEqual(P.capsOf('B'), { power: true, brightness: true, color: true, white: { min: 2700, max: 6500 }, scenes: [], effects: [] });
    assert.deepEqual(P.capsOf('P'), { power: true, brightness: false, color: false, white: null, scenes: [], effects: [] });
});

test('protocol: broadcasts decode for 3.1, 3.3 and 3.5; our own search request is ignored', () => {
    for (const version of ['3.1', '3.3', '3.5']) {
        const b = P.parseBroadcast(P.broadcastFrame({ gwId: DEV, ip: '192.168.1.40', version }));
        assert.deepEqual(b, { gwId: DEV, ip: '192.168.1.40', version, productKey: 'keyxxxxxxxxxxxxx' }, version);
    }
    assert.equal(P.parseBroadcast(P.discoveryRequest('192.168.1.2')), null);
    assert.equal(P.parseBroadcast(Buffer.from('not a frame at all, just some bytes')), null);
    assert.equal(P.parseBroadcast(crypto.randomBytes(200)), null);
});

test('protocol: data points are read from a padded answer, a 3.4 answer and the "data unvalid" answer', () => {
    assert.deepEqual(P.parseDps(Buffer.from('{"devId":"x","dps":{"20":true}}\0\0\0')), { dps: { 20: true } });
    assert.deepEqual(P.parseDps('{"protocol":4,"t":1,"data":{"dps":{"22":500}}}'), { dps: { 22: 500 } });
    assert.deepEqual(P.parseDps('json obj data unvalid'), { device22: true, dps: null });
    assert.deepEqual(P.parseDps(Buffer.alloc(0)), { dps: null });
    assert.deepEqual(P.parseDps('{broken'), { dps: null });
});

/* ---------- driver against the mock light ---------- */

async function withLight(opts, fn) {
    const mock = await startTuyaMock({ devId: DEV, localKey: KEY, ...opts });
    const discoveryPort = await freeUdpPort();
    const config = fakeConfig({});
    const { logger, lines } = captureLogger();
    const d = createTuyaDriver({ sandbox: { tuya: { host: '127.0.0.1', port: mock.port, discoveryPort } }, config, logger, ...FAST });
    try { await fn({ mock, d, config, lines, discoveryPort }); } finally { d.close(); await mock.close(); }
}

for (const version of ['3.1', '3.3', '3.4', '3.5']) {
    test(`driver ${version}: add finds the version, reads the light, turns it on red, reads it back`, () => withLight({ version }, async ({ mock, d, config, lines }) => {
        const r = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', version: 'auto', name: 'Desk lamp' });
        assert.equal(r.warning, null);
        const dev = r.devices[0];
        assert.equal(dev.id, `tuya:${DEV}`);
        assert.equal(dev.name, 'Desk lamp');
        assert.equal(dev.online, true);
        assert.equal(dev.needsPairing, false);
        assert.equal(dev.caps.color, true);
        const saved = config.get().lights.tuya.devices;
        assert.deepEqual(saved.map((x) => [x.devId, x.version, x.schema]), [[DEV, version, 'B']]);
        assert.ok(!JSON.stringify(config.get()).includes(KEY), 'the key is not in settings');
        assert.equal(config.getSecret(`dev:tuya:${DEV}`), KEY);

        await d.setState(dev.id, { on: true, color: { r: 255, g: 0, b: 0 }, brightness: 50 });
        assert.equal(mock.state[20], true);
        assert.equal(mock.state[21], 'colour');
        assert.equal(mock.state[24], '000003e801f4');
        assert.equal(mock.commands.length, 1, 'one command with every data point');
        assert.equal(mock.commands[0].cmd, version >= '3.4' ? 13 : 7);
        assert.deepEqual(await d.getState(dev.id), { on: true, brightness: 50, color: { r: 255, g: 0, b: 0 }, kelvin: null });
        await d.setState(dev.id, { kelvin: 4600, brightness: 80 });
        assert.equal(mock.state[21], 'white');
        assert.equal(mock.state[23], 500);
        assert.equal(mock.state[22], 800);
        await d.setState(dev.id, { on: false });
        assert.equal(mock.state[20], false);
        assert.ok(!lines.join('\n').includes(KEY), 'the key is never logged');
    }));
}

test('driver: requests reuse one connection, which closes when idle and reopens on use', () => withLight({ version: '3.4' }, async ({ mock, d }) => {
    const { devices: [dev] } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', version: '3.4' });
    await Promise.all([d.setState(dev.id, { on: true }), d.getState(dev.id), d.setState(dev.id, { brightness: 30 })]);
    assert.equal(mock.connections, 1);
    await wait(FAST.idleMs + 150);
    await d.getState(dev.id);
    assert.equal(mock.connections, 2);
}));

test('driver: a 3.3 "device22" light is asked with CONTROL_NEW and the data points it has', () => withLight({ version: '3.3', device22: true }, async ({ mock, d }) => {
    const { devices: [dev], warning } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', version: '3.3' });
    assert.equal(warning, null);
    assert.equal(dev.caps.color, true);
    await d.setState(dev.id, { on: true });
    assert.equal(mock.state[20], true);
}));

test('driver: an older light (data points 1-5) is set with its own scale', () => withLight({ version: '3.3', schema: 'A' }, async ({ mock, d, config }) => {
    const { devices: [dev] } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1' });
    assert.equal(config.get().lights.tuya.devices[0].schema, 'A');
    await d.setState(dev.id, { on: true, color: { r: 0, g: 0, b: 255 }, brightness: 100 });
    assert.equal(mock.state[1], true);
    assert.equal(mock.state[2], 'colour');
    assert.equal(mock.state[5], '0000ff00f0ffff');
    await d.setState(dev.id, { kelvin: 6500, brightness: 1 });
    assert.equal(mock.state[4], 255);
    assert.equal(mock.state[3], 25);
}));

test('driver: a light that only sends its new status (no own answer) still counts as set', () => withLight({ version: '3.3', silentControl: true }, async ({ mock, d }) => {
    const { devices: [dev] } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', version: '3.3' });
    await d.setState(dev.id, { on: true });
    assert.equal(mock.state[20], true);
}));

for (const version of ['3.4', '3.5']) {
    test(`driver ${version}: a wrong Local Key is refused with a clear message and nothing is kept`, () => withLight({ version }, async ({ d, config }) => {
        await assert.rejects(d.add({ deviceId: DEV, localKey: 'WRONGwrongWRONG!', address: '127.0.0.1', version: 'auto' }), (e) => e.code === 'bad_key' && /Local Key does not match/.test(e.message));
        assert.equal(config.getSecret(`dev:tuya:${DEV}`), null);
        assert.deepEqual(config.get().lights?.tuya?.devices || [], []);
        assert.deepEqual(d.list(), []);
    }));
}

test('driver: a broadcast lists the light as needing its key; adding the key without an address uses the broadcast', () => withLight({ version: '3.5' }, async ({ mock, d, discoveryPort }) => {
    const p = d.discover({ timeoutMs: 300 });
    await wait(80);
    await mock.broadcast(discoveryPort);
    const found = await p;
    assert.equal(found.length, 1);
    assert.equal(found[0].needsPairing, true);
    assert.equal(found[0].address, '127.0.0.1');
    assert.match(d.notes()[0].message, /needs its Local Key/);
    await assert.rejects(d.setState(found[0].id, { on: true }), { code: 'needs_pairing' });
    const { devices: [dev] } = await d.add({ deviceId: DEV, localKey: KEY });
    assert.equal(dev.online, true);
    assert.equal(dev.needsPairing, false);
}));

test('driver: settings bring a saved light back after a restart, and forget removes the key', async () => {
    const mock = await startTuyaMock({ devId: DEV, localKey: KEY, version: '3.3' });
    const discoveryPort = await freeUdpPort();
    const sandbox = { tuya: { host: '127.0.0.1', port: mock.port, discoveryPort } };
    const config = fakeConfig({});
    try {
        const a = createTuyaDriver({ sandbox, config, ...FAST });
        await a.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', name: 'Shelf' });
        a.close();
        const b = createTuyaDriver({ sandbox, config, ...FAST });
        assert.deepEqual(b.list().map((x) => [x.id, x.name, x.needsPairing]), [[`tuya:${DEV}`, 'Shelf', false]]);
        await b.setState(`tuya:${DEV}`, { on: true });
        assert.equal(mock.state[20], true);
        b.forget(`tuya:${DEV}`);
        assert.equal(config.getSecret(`dev:tuya:${DEV}`), null);
        assert.deepEqual(config.get().lights.tuya.devices, []);
        b.close();
    } finally { await mock.close(); }
});

test('driver: input checks, sandbox refusals, no Tuya without a sandbox block', async () => {
    const config = fakeConfig({});
    const d = createTuyaDriver({ sandbox: { tuya: { host: '127.0.0.1', port: 1, discoveryPort: 1 } }, config, ...FAST });
    await assert.rejects(d.add({ deviceId: 'bad id!', localKey: KEY }), { code: 'bad_params' });
    await assert.rejects(d.add({ deviceId: DEV, localKey: 'short' }), { code: 'bad_params' });
    await assert.rejects(d.add({ deviceId: DEV, localKey: KEY, address: '192.168.1.50' }), { code: 'sandbox_refused' });
    await assert.rejects(d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', version: '2.0' }), { code: 'bad_params' });
    await assert.rejects(d.importCloud({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'us' }), { code: 'sandbox_refused' });
    d.close();
    const none = createTuyaDriver({ sandbox: {}, config, ...FAST });
    assert.deepEqual(await none.discover({ timeoutMs: 300 }), []);
    await assert.rejects(none.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1' }), { code: 'device_unreachable' });
    none.close();
});

test('driver 3.2: the light gets "3.2" in the version header and is asked like a device22 light', () => withLight({ version: '3.2' }, async ({ mock, d, config }) => {
    const { devices: [dev], warning } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', version: '3.2' });
    assert.equal(warning, null);
    assert.equal(config.get().lights.tuya.devices[0].version, '3.2');
    await d.setState(dev.id, { on: true, brightness: 40 });
    assert.equal(mock.state[20], true);
    assert.equal(mock.state[22], 400);
}));

test('driver: a white-only bulb is not offered colour, also after a restart, and is never put in colour mode', async () => {
    const mock = await startTuyaMock({ devId: DEV, localKey: KEY, version: '3.3', points: ['20', '21', '22', '23'] });
    const sandbox = { tuya: { host: '127.0.0.1', port: mock.port, discoveryPort: await freeUdpPort() } };
    const config = fakeConfig({});
    try {
        const a = createTuyaDriver({ sandbox, config, ...FAST });
        const { devices: [dev] } = await a.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1' });
        assert.deepEqual([dev.caps.brightness, dev.caps.color, !!dev.caps.white], [true, false, true]);
        assert.deepEqual(config.get().lights.tuya.devices[0].points, ['20', '21', '22', '23']);
        a.close();
        const b = createTuyaDriver({ sandbox, config, ...FAST });
        assert.equal(b.list()[0].caps.color, false, 'still no colour before the light has answered again');
        await b.setState(dev.id, { on: true, color: { r: 255, g: 0, b: 0 } });
        assert.equal(mock.state[20], true);
        assert.equal(mock.state[21], 'white');
        assert.ok(!('24' in mock.state));
        assert.deepEqual(mock.commands.map((c) => Object.keys(c.dps)), [['20']]);
        b.close();
    } finally { await mock.close(); }
});

test('driver: a command the light refuses is an error, not a success', () => withLight({ version: '3.3', refuse: true }, async ({ mock, d }) => {
    const { devices: [dev] } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', version: '3.3' });
    await assert.rejects(d.setState(dev.id, { on: true }), { code: 'driver_error' });
    assert.equal(mock.state[20], false);
    assert.equal((await d.getState(dev.id)).on, false);
}));

test('driver: a light that answers a query only with a status frame is still read', () => withLight({ version: '3.3', statusOnly: true }, async ({ d }) => {
    const { devices: [dev], warning } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1' });
    assert.equal(warning, null);
    assert.equal(dev.online, true);
    assert.equal((await d.getState(dev.id)).brightness, 100);
}));

test('driver: a wrong key for a light that already works changes nothing about it', () => withLight({ version: '3.4' }, async ({ mock, d, config }) => {
    const { devices: [dev] } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', name: 'Desk lamp' });
    const saved = JSON.stringify(config.get().lights.tuya.devices);
    await assert.rejects(d.add({ deviceId: DEV, localKey: 'WRONGwrongWRONG!', address: '127.0.0.1', name: 'Oops' }), { code: 'bad_key' });
    // the wrong version as well: the light does not answer at all, which is no reason to replace a key that works
    await assert.rejects(d.add({ deviceId: DEV, localKey: 'WRONGwrongWRONG!', address: '127.0.0.1', version: '3.5', name: 'Oops' }), { code: 'device_unreachable' });
    assert.equal(config.getSecret(`dev:tuya:${DEV}`), KEY);
    assert.equal(JSON.stringify(config.get().lights.tuya.devices), saved);
    assert.deepEqual(d.list().map((x) => [x.name, x.needsPairing]), [['Desk lamp', false]]);
    await d.setState(dev.id, { on: true });
    assert.equal(mock.state[20], true);
}));

test('driver: a Device ID that is not on the network leaves nothing behind', () => withLight({ version: '3.3' }, async ({ d, config }) => {
    await assert.rejects(d.add({ deviceId: 'bf00000000000000000000', localKey: KEY }), { code: 'device_unreachable' });
    assert.deepEqual(d.list(), []);
    assert.equal(config.getSecret('dev:tuya:bf00000000000000000000'), null);
}));

test('driver: requests made while the version is being found wait for it and all succeed', async () => {
    const mock = await startTuyaMock({ devId: DEV, localKey: KEY, version: '3.5' });
    const config = fakeConfig({ lights: { tuya: { devices: [{ devId: DEV, name: 'Desk lamp', ip: '127.0.0.1', version: null, schema: null }] } } });
    config.setSecret(`dev:tuya:${DEV}`, KEY);
    const d = createTuyaDriver({ sandbox: { tuya: { host: '127.0.0.1', port: mock.port, discoveryPort: await freeUdpPort() } }, config, ...FAST });
    try {
        const id = `tuya:${DEV}`;
        const [a, b] = await Promise.all([d.getState(id), d.getState(id), d.setState(id, { on: true })]);
        assert.equal(a.brightness, 100);
        assert.equal(b.brightness, 100);
        assert.equal(mock.state[20], true);
        assert.equal(config.get().lights.tuya.devices[0].version, '3.5');
    } finally { d.close(); await mock.close(); }
});

test('driver: forgetting a light while requests wait ends them with an error, never a crash', () => withLight({ version: '3.4' }, async ({ d }) => {
    const { devices: [dev] } = await d.add({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', version: '3.4' });
    await wait(FAST.idleMs + 150);   // the connection is closed again: the next request has to open one
    const loose = [];
    const onLoose = (e) => loose.push(e);
    process.on('unhandledRejection', onLoose);
    try {
        const first = d.setState(dev.id, { on: true });
        const second = d.getState(dev.id);
        d.forget(dev.id);
        const res = await Promise.allSettled([first, second]);
        assert.deepEqual(res.map((x) => x.status), ['rejected', 'rejected']);
        assert.ok(res.every((x) => ['needs_pairing', 'device_unreachable'].includes(x.reason.code)), res.map((x) => x.reason.code).join());
        await wait(FAST.timeoutMs + 200);
        assert.deepEqual(loose, []);
        assert.deepEqual(d.list(), []);
    } finally { process.removeListener('unhandledRejection', onLoose); }
}));

test('driver: a light\'s address is where its broadcast came from, not what the packet claims', () => withLight({ version: '3.3' }, async ({ mock, d, discoveryPort }) => {
    const p = d.discover({ timeoutMs: 300 });
    await wait(80);
    await mock.broadcast(discoveryPort, '10.9.9.9');
    const found = await p;
    assert.deepEqual(found.map((x) => x.address), ['127.0.0.1']);
}));

test('protocol: brightness alone leaves scene mode first; a plain-text answer on 3.3 is not a key error', () => {
    assert.deepEqual(P.dpsForState('B', { brightness: 100 }, { 20: true, 21: 'scene', 22: 10 }), { 21: 'white', 22: 1000 });
    assert.deepEqual(P.dpsForState('B', { brightness: 100 }, { 20: true, 21: 'white', 22: 10 }), { 22: 1000 });
    const text = Buffer.from('json obj data unvalid');
    const { frame } = P.readFrame(P.pack55aa({ seq: 1, cmd: 10, payload: text, retcode: 0 }));
    assert.equal(P.openFrame(frame, { version: '3.3', key: Buffer.from(KEY, 'latin1') }).payload.toString(), 'json obj data unvalid');
});

/* ---------- cloud key import ---------- */


function fakeTuya(routes) {
    const calls = [];
    const request = async ({ host, path, headers }) => {
        calls.push({ host, path, headers });
        const [p] = path.split('?');
        for (const [re, body] of routes) if (re.test(p)) return typeof body === 'function' ? body(path) : body;
        return { success: false, code: 1100, msg: 'unknown path' };
    };
    return { request, calls };
}

test('cloud: the signature follows Tuya\'s formula', () => {
    const t = '1700000000000';
    const want = crypto.createHmac('sha256', ACCESS_SECRET)
        .update(`${ACCESS_ID}tok${t}GET\n${crypto.createHash('sha256').update('').digest('hex')}\n\n/v1.0/x?a=1&b=2`).digest('hex').toUpperCase();
    assert.equal(sign({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, token: 'tok', t, method: 'GET', path: '/v1.0/x', query: { b: '2', a: '1' } }), want);
});

test('cloud: with a Device ID the account\'s lights come back with keys; plugs and hub lights are counted, not kept', async () => {
    const { request, calls } = fakeTuya([
        [/^\/v1\.0\/token$/, { success: true, result: { access_token: 'TOKEN123' } }],
        [/^\/v1\.0\/devices\/bf0123456789abcdefgh12$/, { success: true, result: { uid: 'az1234' } }],
        [/^\/v1\.0\/users\/az1234\/devices$/, { success: true, result: [
            { id: DEV, name: 'Desk lamp', local_key: KEY, category: 'dj', product_name: 'Lightinginside A19' },
            { id: 'bf9999999999aaaaaaaaaa', name: 'Strip', local_key: 'abcdefghijklmnop', category: 'dd' },
            { id: 'bf8888888888bbbbbbbbbb', name: 'Plug', local_key: 'abcdefghijklmnop', category: 'cz' },
            { id: 'bf7777777777cccccccccc', name: 'Zigbee bulb', local_key: 'abcdefghijklmnop', category: 'dj', sub: true },
        ] }],
    ]);
    const r = await fetchTuyaLights({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'eu', deviceId: DEV, request, now: () => 1700000000000 });
    assert.deepEqual(r.lights.map((l) => [l.id, l.name, l.key, l.model]), [[DEV, 'Desk lamp', KEY, 'Lightinginside A19'], ['bf9999999999aaaaaaaaaa', 'Strip', 'abcdefghijklmnop', '']]);
    assert.deepEqual(r.skipped, { other: 1, subDevices: 1 });
    assert.ok(calls.every((c) => c.host === REGIONS.eu.host));
    assert.equal(calls[0].headers.access_token, undefined);
    assert.equal(calls[1].headers.access_token, 'TOKEN123');
    assert.ok(calls.every((c) => c.headers.sign_method === 'HMAC-SHA256' && /^[0-9A-F]{64}$/.test(c.headers.sign)));
    assert.ok(!JSON.stringify(calls).includes(ACCESS_SECRET), 'the secret is never sent');
});

test('cloud: without a Device ID the linked accounts are paged; Tuya errors become what to do', async () => {
    const { request } = fakeTuya([
        [/^\/v1\.0\/token$/, { success: true, result: { access_token: 'T' } }],
        [/associated-users\/devices$/, (path) => (path.includes('last_row_key')
            ? { success: true, result: { devices: [{ uid: 'u2' }], has_more: false } }
            : { success: true, result: { devices: [{ uid: 'u1' }], has_more: true, last_row_key: 'R1' } })],
        [/^\/v1\.3\/iot-03\/devices$/, (path) => ({ success: true, result: { list: path.includes('source_id=u1') ? [{ id: DEV, name: 'A', local_key: KEY, category: 'dj' }] : [], has_more: false } })],
    ]);
    const r = await fetchTuyaLights({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'us', request });
    assert.deepEqual(r.lights.map((l) => l.id), [DEV]);

    // One list has a light's key and the other light without its key: both lists are read and joined.
    const OTHER = 'bf5555555555dddddddddd';
    const mixed = fakeTuya([
        [/^\/v1\.0\/token$/, { success: true, result: { access_token: 'T' } }],
        [/associated-users\/devices$/, { success: true, result: { devices: [{ id: OTHER, uid: 'u1', name: 'Strip', local_key: 'abcdefghijklmnop', category: 'dd' }, { id: DEV, uid: 'u1', name: 'A', category: 'dj' }], has_more: false } }],
        [/^\/v1\.3\/iot-03\/devices$/, { success: true, result: { list: [{ id: DEV, local_key: KEY }], has_more: false } }],
    ]);
    const m = await fetchTuyaLights({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'us', request: mixed.request });
    assert.deepEqual(m.lights.map((l) => [l.id, l.key]).sort(), [[DEV, KEY], [OTHER, 'abcdefghijklmnop']].sort());

    const expired = fakeTuya([[/token/, { success: false, code: 1010, msg: 'token invalid' }]]);
    await assert.rejects(fetchTuyaLights({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'us', request: expired.request }), (e) => /IoT Core/.test(e.message) && !e.message.includes(ACCESS_SECRET));
    const badSign = fakeTuya([[/token/, { success: false, code: 1004, msg: 'sign invalid' }]]);
    await assert.rejects(fetchTuyaLights({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'us', request: badSign.request }), /Access ID or Access Secret/);
    const none = fakeTuya([[/token/, { success: true, result: { access_token: 'T' } }], [/associated-users/, { success: true, result: { devices: [], has_more: false } }]]);
    await assert.rejects(fetchTuyaLights({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'us', request: none.request }), /Link App Account/);
    await assert.rejects(fetchTuyaLights({ accessId: 'x', accessSecret: ACCESS_SECRET, region: 'us', request }), { code: 'bad_params' });
    await assert.rejects(fetchTuyaLights({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'mars', request }), { code: 'bad_params' });
});

test('cloud import through the driver: keys saved as secrets, addresses from broadcasts, then controlled locally', () => withLight({ version: '3.3' }, async ({ mock, discoveryPort, config }) => {
    const { request } = fakeTuya([
        [/^\/v1\.0\/token$/, { success: true, result: { access_token: 'T' } }],
        [/^\/v1\.0\/devices\//, { success: true, result: { uid: 'u1' } }],
        [/^\/v1\.0\/users\/u1\/devices$/, { success: true, result: [{ id: DEV, name: 'Desk lamp', local_key: KEY, category: 'dj' }] }],
    ]);
    const d = createTuyaDriver({ sandbox: { tuya: { host: '127.0.0.1', port: mock.port, discoveryPort } }, config, transports: { tuyaCloud: request }, ...FAST });
    try {
        const p = d.importCloud({ accessId: ACCESS_ID, accessSecret: ACCESS_SECRET, region: 'us', deviceId: DEV });
        await wait(100);
        await mock.broadcast(discoveryPort);
        const r = await p;
        assert.deepEqual(r.devices.map((x) => [x.name, x.online, x.address]), [['Desk lamp', true, '127.0.0.1']]);
        assert.equal(config.getSecret(`dev:tuya:${DEV}`), KEY);
        assert.ok(!JSON.stringify(config.get()).includes(ACCESS_SECRET), 'the Access Secret is not kept');
        await d.setState(`tuya:${DEV}`, { on: true });
        assert.equal(mock.state[20], true);
    } finally { d.close(); }
}));

/* ---------- the lights manager ---------- */

test('manager: tuya is a kind of light; addTuya then light.color reaches the light', async () => {
    assert.ok(DRIVER_NAMES.includes('tuya'));
    const mock = await startTuyaMock({ devId: DEV, localKey: KEY, version: '3.5' });
    const discoveryPort = await freeUdpPort();
    const config = fakeConfig({ lights: { enabled: true, drivers: {}, known: [] } });
    const lights = createLights({ config, sandbox: { tuya: { host: '127.0.0.1', port: mock.port, discoveryPort } }, timing: { tuyaTimeoutMs: 800, tuyaIdleMs: 300, tuyaListenMs: 300 } });
    try {
        const r = await lights.addTuya({ deviceId: DEV, localKey: KEY, address: '127.0.0.1', name: 'Key light' });
        assert.deepEqual(r.devices.map((x) => [x.id, x.driver, x.name]), [[`tuya:${DEV}`, 'tuya', 'Key light']]);
        assert.equal(config.get().lights.known[0].id, `tuya:${DEV}`);
        const run = await lights.run('light.color', { device: `tuya:${DEV}`, color: '#00ff00' });
        assert.deepEqual(run.applied, [`tuya:${DEV}`]);
        assert.equal(mock.state[21], 'colour');
        assert.equal(mock.state[24].slice(0, 4), '0078');
        await assert.rejects(lights.addTuya({ deviceId: 'no', localKey: KEY }), { code: 'bad_params' });
        config.update({ lights: { drivers: { tuya: false } } });
        await assert.rejects(lights.addTuya({ deviceId: DEV, localKey: KEY }), { code: 'not_supported' });
    } finally { lights.close(); await mock.close(); }
});
