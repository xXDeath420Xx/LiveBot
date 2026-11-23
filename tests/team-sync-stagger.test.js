// Hourly team sync spreading (ops audit 2026-11-22 L1: every team of every bot started in the same tick at :00
// and stalled the main bot's event loop for ~0.9 s). utils/stagger.js has no DB or logger imports.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runStaggered, hourlyMinute } from '../utils/stagger.js';
import { listenHost } from '../utils/listen-host.js';

test('runStaggered runs one item at a time, yields before each and pauses between', async () => {
    const events = [];
    let running = 0, maxRunning = 0;
    const res = await runStaggered([1, 2, 3], async (x) => {
        running++; maxRunning = Math.max(maxRunning, running);
        events.push(`run${x}`);
        await new Promise(r => setTimeout(r, 5));
        running--;
        if (x === 2) throw new Error('boom');
        return x * 10;
    }, { gapMs: 7, sleep: async (ms) => { events.push(`sleep${ms}`); }, yieldFn: async () => { events.push('yield'); } });
    assert.equal(maxRunning, 1);
    assert.deepEqual(events, ['yield', 'run1', 'sleep7', 'yield', 'run2', 'sleep7', 'yield', 'run3']);
    assert.deepEqual(res.map(r => r.status), ['fulfilled', 'rejected', 'fulfilled']);
    assert.equal(res[0].value, 10);
    assert.equal(res[1].reason.message, 'boom');
});

test('runStaggered: empty and null lists', async () => {
    assert.deepEqual(await runStaggered([], async () => 1), []);
    assert.deepEqual(await runStaggered(null, async () => 1), []);
});

test('runStaggered lets timers run between items (the event loop is not held)', async () => {
    let ticks = 0;
    const iv = setInterval(() => { ticks++; }, 1);
    await runStaggered(Array.from({ length: 5 }), () => { const t = Date.now(); while (Date.now() - t < 3); }, { gapMs: 2 });
    clearInterval(iv);
    assert.ok(ticks >= 3, `timer ran ${ticks} times`);
});

test('hourlyMinute is stable, never :00-:02 and within range', () => {
    const m = hourlyMinute('team-sync');
    assert.equal(m, hourlyMinute('team-sync'));
    for (const name of ['team-sync', 'a', 'b', 'xyz', '']) {
        const v = hourlyMinute(name);
        assert.ok(v >= 3 && v <= 50, `${name}: ${v}`);
    }
});

test('listenHost: loopback by default, * / all for every interface, explicit address kept', () => {
    assert.equal(listenHost('X', {}), '127.0.0.1');
    assert.equal(listenHost('X', { X: '' }), '127.0.0.1');
    assert.equal(listenHost('X', { X: '*' }), undefined);
    assert.equal(listenHost('X', { X: 'ALL' }), undefined);
    assert.equal(listenHost('X', { X: '10.1.2.3' }), '10.1.2.3');
});
