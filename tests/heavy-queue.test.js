/*
 * core/heavy-queue.js: bounded concurrency, per-key (per-channel) order, backpressure and metrics for the heavy
 * per-message checks (OCR, AI classify, AI screening). Pure: no DB, no network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeavyQueue, HeavySkip, takeHeavyQueueStats, screenQueue, classifyQueue, ocrQueue } from '../core/heavy-queue.js';
import { registerPerfSource, takeMinute } from '../core/perf/perf-metrics.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function deferred() { let resolve; const p = new Promise((r) => { resolve = r; }); return { p, resolve }; }

test('never more than `concurrency` jobs run at once', async () => {
    const q = createHeavyQueue({ name: 't', concurrency: 3, maxDepth: 100, lowDepth: 100 });
    let now = 0; let peak = 0;
    const jobs = Array.from({ length: 12 }, (_, i) => q.run(async () => { now++; peak = Math.max(peak, now); await sleep(5); now--; return i; }));
    assert.deepEqual(await Promise.all(jobs), [...Array(12).keys()]);
    assert.equal(peak, 3);
});

test('jobs with the same key (a channel) finish in submission order, other keys run alongside', async () => {
    const q = createHeavyQueue({ name: 't', concurrency: 8, maxDepth: 100, lowDepth: 100 });
    const done = [];
    const gate = deferred();
    const a1 = q.run(async () => { await gate.p; done.push('a1'); }, { key: 'A' });
    const a2 = q.run(async () => { done.push('a2'); }, { key: 'A' });
    const b1 = q.run(async () => { done.push('b1'); }, { key: 'B' });
    await b1;
    assert.deepEqual(done, ['b1'], 'channel B is not held up by channel A');
    gate.resolve();
    await Promise.all([a1, a2]);
    assert.deepEqual(done, ['b1', 'a1', 'a2']);
});

test('per-key order holds with random job times', async () => {
    const q = createHeavyQueue({ name: 't', concurrency: 4, maxDepth: 1000, lowDepth: 1000 });
    const seen = { A: [], B: [], C: [] };
    const all = [];
    for (let i = 0; i < 60; i++) {
        const k = 'ABC'[i % 3];
        all.push(q.run(async () => { await sleep(Math.floor(Math.random() * 4)); seen[k].push(i); }, { key: k }));
    }
    await Promise.all(all);
    for (const k of 'ABC') assert.deepEqual(seen[k], [...seen[k]].sort((x, y) => x - y));
});

test('backpressure: low-priority work is shed first, then everything past maxDepth', async () => {
    const q = createHeavyQueue({ name: 't', concurrency: 1, maxDepth: 4, lowDepth: 2 });
    const gate = deferred();
    const running = q.run(() => gate.p);                    // occupies the only slot
    const waiting = [q.run(async () => 1), q.run(async () => 2)];
    await assert.rejects(q.run(async () => 'low', { low: true }), (e) => e instanceof HeavySkip && e.reason === 'low_priority');
    waiting.push(q.run(async () => 3), q.run(async () => 4));
    await assert.rejects(q.run(async () => 'x'), (e) => e instanceof HeavySkip && e.reason === 'full');
    gate.resolve();
    await running;
    assert.deepEqual(await Promise.all(waiting), [1, 2, 3, 4]);
    const s = q.take();
    assert.equal(s.shed_low, 1); assert.equal(s.shed_full, 1); assert.equal(s.depth_max, 4); assert.equal(s.started, 5);
});

test('a job that waited past maxWaitMs is shed when its turn comes', async () => {
    let t = 0;
    const q = createHeavyQueue({ name: 't', concurrency: 1, maxDepth: 10, lowDepth: 10, maxWaitMs: 1000, now: () => t });
    const gate = deferred();
    const first = q.run(() => gate.p);
    const late = q.run(async () => 'ran');
    t = 5000;
    gate.resolve();
    await first;
    await assert.rejects(late, (e) => e instanceof HeavySkip && e.reason === 'stale');
    assert.equal(q.take().shed_stale, 1);
});

test('a failing job rejects its caller and frees its slot and key', async () => {
    const q = createHeavyQueue({ name: 't', concurrency: 1, maxDepth: 10, lowDepth: 10 });
    await assert.rejects(q.run(async () => { throw new Error('boom'); }, { key: 'A' }), /boom/);
    assert.equal(await q.run(async () => 'next', { key: 'A' }), 'next');
    assert.equal(q.running, 0);
});

test('wait times are measured', async () => {
    const q = createHeavyQueue({ name: 't', concurrency: 1, maxDepth: 10, lowDepth: 10 });
    await Promise.all([q.run(() => sleep(30)), q.run(async () => {})]);
    const s = q.take();
    assert.ok(s.waits_max_ms >= 25, `waited ${s.waits_max_ms} ms`);
    assert.equal(q.take().waits_max_ms, 0, 'counters reset each minute');
});

test('the shared queues report on the per-minute perf line as heavyq_*', async () => {
    assert.equal(ocrQueue.limits.concurrency, 1, 'one OCR at a time per process, as before');
    assert.ok(classifyQueue.limits.concurrency >= 1 && screenQueue.limits.concurrency >= classifyQueue.limits.concurrency);
    await ocrQueue.run(async () => {});
    registerPerfSource('heavyq', takeHeavyQueueStats);
    const line = takeMinute();
    assert.equal(line.heavyq_ocr_started, 1);
    for (const k of ['heavyq_screen_depth', 'heavyq_classify_depth', 'heavyq_ocr_waits_p95_ms', 'heavyq_ocr_shed_low']) assert.ok(k in line, k);
});
