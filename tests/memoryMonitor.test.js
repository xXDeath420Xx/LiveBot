// utils/memoryMonitor.js: the growth warning must compare against a settled baseline, not the heap at boot.
import './fixtures/test-log-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { default: logger } = await import('../utils/logger.js');
const { MemoryMonitor } = await import('../utils/memoryMonitor.js');

const MB = 1024 * 1024;

function run(heapSeriesMB, options = {}) {
    let i = 0;
    const memoryUsage = () => {
        const h = heapSeriesMB[Math.min(i++, heapSeriesMB.length - 1)] * MB;
        return { heapUsed: h, heapTotal: h * 1.2, rss: h * 1.5, external: 0 };
    };
    const warnings = [];
    const origWarn = logger.warn;
    logger.warn = (msg, data) => { warnings.push({ msg, data }); };
    try {
        const m = new MemoryMonitor({ memoryUsage, ...options });
        for (let k = 0; k < heapSeriesMB.length; k++) m.check();
    } finally {
        logger.warn = origWarn;
    }
    return warnings.filter(w => w.msg === '[MemoryMonitor] Significant memory growth detected');
}

test('heap rising from boot to a flat plateau is not reported as growth', () => {
    // Boot reading 221 MB, bot finishes loading, then a steady ~350-380 MB for an hour (the 2026-11-29 pattern).
    const series = [221, 260, 300, 330, 345, 350, 355, 360, 350, 365];
    for (let k = 0; k < 60; k++) series.push(350 + (k % 4) * 10);
    assert.equal(run(series).length, 0);
});

test('real growth after warm-up is still reported', () => {
    const series = [221, 300, 350, 350, 350, 350, 350, 350, 350, 350];
    for (let k = 0; k < 30; k++) series.push(350 + k * 10); // 350 -> 640 MB
    const warnings = run(series);
    assert.ok(warnings.length > 0);
    assert.equal(warnings[0].data.firstMB, 350);
});

test('warm-up length can be set to 0', () => {
    const series = [100, 100, 100, 100, 100, 100, 100, 100, 100, 200];
    assert.equal(run(series, { warmupChecks: 0 }).length, 1);
});
