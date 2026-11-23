import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeartLink, createSender, parseHeartRate, usable, linkState, HEART_TIMING } from '../dashboard/public/js/studio-web/heart.js';

/*
 * Studio Web heart rate (dashboard/public/js/studio-web/heart.js) with a fake Web Bluetooth device and a fake clock: the same
 * 0.2.20 timing as the desktop app (desktop/studio/src/main/heart-rate.js): a pause holds the link, notifications again at
 * 20 s, reconnect only at 60 s; a real disconnect reconnects after 1 s; Reconnect connects at once; one send a second.
 */
function fakeClock() {
    let t = 0; let seq = 0;
    const timers = new Map();
    return {
        now: () => t,
        setTimer: (fn, ms) => { const id = ++seq; timers.set(id, { at: t + Math.max(0, ms), fn }); return id; },
        clearTimer: (id) => { timers.delete(id); },
        async advance(ms) {
            const end = t + ms;
            for (;;) {
                const next = [...timers.entries()].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
                if (!next) break;
                timers.delete(next[0]); t = next[1].at; await next[1].fn();
                for (let i = 0; i < 5; i++) await Promise.resolve();
            }
            t = end;
            for (let i = 0; i < 5; i++) await Promise.resolve();
        },
    };
}

function fakeDevice() {
    const d = {
        name: 'Galaxy Watch8 Classic', connects: 0, subs: 0, unsubs: 0, listeners: {}, failNext: 0,
        addEventListener(n, fn) { (this.listeners[n] ||= new Set()).add(fn); },
        removeEventListener(n, fn) { this.listeners[n]?.delete(fn); },
    };
    const chrListeners = new Set();
    const chr = {
        addEventListener: (n, fn) => chrListeners.add(fn), removeEventListener: (n, fn) => chrListeners.delete(fn),
        async startNotifications() { d.subs++; }, async stopNotifications() { d.unsubs++; },
    };
    d.gatt = {
        connected: false,
        async connect() {
            d.connects++;
            if (d.failNext > 0) { d.failNext--; throw new Error('unreachable'); }
            d.gatt.connected = true;
            return { getPrimaryService: async (s) => { if (s === 'battery_service') throw new Error('no battery'); return { getCharacteristic: async () => chr }; } };
        },
        disconnect() { if (!d.gatt.connected) return; d.gatt.connected = false; for (const fn of d.listeners.gattserverdisconnected || []) fn(); },
    };
    d.beat = (bpm, flags = 0x00) => { const v = new DataView(Uint8Array.from([flags, bpm]).buffer); for (const fn of chrListeners) fn({ target: { value: v } }); };
    d.drop = () => { d.gatt.connected = false; for (const fn of d.listeners.gattserverdisconnected || []) fn(); };
    return d;
}

async function linked() {
    const clock = fakeClock();
    const dev = fakeDevice();
    const readings = [];
    const states = [];
    const link = createHeartLink({ bluetooth: { requestDevice: async () => dev }, ...clock, onReading: (r) => readings.push(r), onState: (s) => states.push(s.state) });
    await link.pick();
    await clock.advance(0);
    return { clock, dev, link, readings, states };
}

test('parse the GATT heart-rate measurement like the desktop app; worn and 25 to 250 only', () => {
    assert.deepEqual(parseHeartRate(Uint8Array.from([0x00, 72])), { bpm: 72, contactSupported: false, contact: null, rr: [] });
    assert.equal(parseHeartRate(Uint8Array.from([0x01, 0x2c, 0x01])).bpm, 300);
    const rr = parseHeartRate(Uint8Array.from([0x10, 60, 0x00, 0x04]));
    assert.deepEqual(rr.rr, [1000]);
    assert.equal(usable(parseHeartRate(Uint8Array.from([0x04, 80]))), false, 'contact supported but not worn');
    assert.equal(usable(parseHeartRate(Uint8Array.from([0x06, 80]))), true);
    assert.equal(usable(parseHeartRate(Uint8Array.from([0x00, 10]))), false);
    assert.equal(parseHeartRate(Uint8Array.from([0x00])), null);
    assert.deepEqual(['connected', 'waiting', 'reconnecting', 'connecting', 'off', 'error'].map(linkState), ['live', 'reconnecting', 'reconnecting', 'reconnecting', 'off', 'off']);
    assert.deepEqual([HEART_TIMING.resubscribeMs, HEART_TIMING.lostMs], [20_000, 60_000]);
});

test('a 25 s pause holds the link: notifications again once at 20 s, no reconnect, readings carry on', async () => {
    const { clock, dev, link, readings } = await linked();
    assert.equal(dev.connects, 1);
    dev.beat(80);
    assert.equal(link.status().state, 'connected');
    await clock.advance(19_000);
    assert.equal(dev.unsubs, 0);
    await clock.advance(2000);   // 21 s
    assert.equal(dev.unsubs, 1, 're-subscribed once on the held link');
    assert.equal(dev.connects, 1, 'not reconnected');
    assert.equal(link.status().state, 'connected', 'a pause is still connected (link live)');
    await clock.advance(4000);   // 25 s
    dev.beat(82);
    assert.equal(readings.length, 2);
    await clock.advance(50_000);
    assert.equal(dev.connects, 1, 'the count started again at the reading');
});

test('60 s without a reading: the link is given up and reconnected; a real disconnect reconnects after 1 s', async () => {
    const { clock, dev, link } = await linked();
    dev.beat(90);
    await clock.advance(59_000);
    assert.equal(dev.connects, 1);
    await clock.advance(1500);
    assert.equal(link.status().state === 'reconnecting' || dev.connects === 2, true);
    await clock.advance(1000);
    assert.equal(dev.connects, 2, 'reconnected after 60 s + 1 s');

    dev.beat(91);
    dev.drop();
    assert.equal(link.status().state, 'reconnecting');
    await clock.advance(900);
    assert.equal(dev.connects, 2);
    await clock.advance(200);
    assert.equal(dev.connects, 3, 'a real disconnect: back after 1 s');
});

test('failed connects step 1, 2, 3, 5 s; Reconnect skips the wait; Stop ends it', async () => {
    const { clock, dev, link } = await linked();
    dev.drop();
    dev.failNext = 3;
    await clock.advance(1000); assert.equal(dev.connects, 2);   // fails
    await clock.advance(1000); assert.equal(dev.connects, 3);   // fails after 1 s step
    await clock.advance(2000); assert.equal(dev.connects, 4);   // fails after 2 s step
    await clock.advance(1000); assert.equal(dev.connects, 4, 'waiting on the 3 s step');
    const r = link.reconnect();
    assert.deepEqual(r, { ok: true, state: 'reconnecting' });
    await clock.advance(0);
    assert.equal(dev.connects, 5, 'Reconnect connects now');
    assert.equal(link.status().name, 'Galaxy Watch8 Classic', 'and keeps the watch');
    link.stop();
    assert.equal(link.status().state, 'off');
    await clock.advance(120_000);
    assert.equal(dev.connects, 5);
});

test('sender: at most one a second, the same number again only after 3 s, nothing made up during a pause', async () => {
    const clock = fakeClock();
    const sent = [];
    await clock.advance(5000);
    const s = createSender({ send: (r) => sent.push([clock.now(), r.bpm]), ...clock });
    s.push({ bpm: 80 }); s.push({ bpm: 81 });
    await clock.advance(1000);
    s.push({ bpm: 81 });
    await clock.advance(1000);
    s.push({ bpm: 81 });
    await clock.advance(10_000);
    assert.deepEqual(sent, [[5000, 80], [6000, 81]], 'the second waits for the next second; repeats within 3 s are dropped');
    s.push({ bpm: 81 });
    assert.deepEqual(sent.at(-1), [17000, 81], 'repeat after 3 s');
    s.close();
});

test('no Web Bluetooth (Firefox, Safari, an OBS dock): pick says so', async () => {
    const link = createHeartLink({ bluetooth: undefined });
    assert.equal(link.supported, false);
    await assert.rejects(link.pick(), (e) => e.code === 'not_supported');
});
