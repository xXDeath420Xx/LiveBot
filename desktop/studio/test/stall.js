'use strict';
/*
 * J1: how long the main thread was stalled while fn() ran.
 *   stallDuring(fn) → { result, eldMaxMs, gapMaxMs, samples }
 * perf_hooks monitorEventLoopDelay (resolution 1 ms) records the event loop's delays; on Windows an idle loop sleeps in
 * steps of ~15.6 ms, which the monitor would count as delay, so a setImmediate heartbeat keeps the loop turning (and
 * gapMaxMs is the longest time between two heartbeats, a second, direct measure). The monitor starts only once the loop
 * has turned, and stops after it has turned again, so a stall at either end is recorded.
 *   scaled(ms)              a time limit times CF_TEST_TIME_SCALE (default 1), for a slow test runner
 *   withRetry(fn, ok)       fn() once more when ok(its result) is false (a busy runner); the second result is final
 */
const { monitorEventLoopDelay } = require('node:perf_hooks');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function stallDuring(fn) {
    const h = monitorEventLoopDelay({ resolution: 1 });
    let gapMaxMs = 0;
    let beating = true;
    let last = performance.now();
    const beat = () => {
        const t = performance.now();
        gapMaxMs = Math.max(gapMaxMs, t - last);
        last = t;
        if (beating) setImmediate(beat);
    };
    h.enable();
    setImmediate(beat);
    await sleep(20);
    gapMaxMs = 0;
    let result;
    try {
        result = await fn();
    } finally {
        await sleep(30);
        beating = false;
        h.disable();
    }
    return { result, eldMaxMs: h.max / 1e6, gapMaxMs, samples: h.count };
}

const SCALE = Number(process.env.CF_TEST_TIME_SCALE) > 0 ? Number(process.env.CF_TEST_TIME_SCALE) : 1;
const scaled = (ms) => ms * SCALE;

async function withRetry(fn, ok) {
    const first = await fn();
    return ok(first) ? first : fn();
}

module.exports = { stallDuring, scaled, withRetry };
