/**
 * Run fn(item, index) for each item one after another, yielding to the event loop before each one and waiting gapMs
 * between items. Used by the hourly team sync, which used to start the sync of every team for every bot in the same
 * tick and stalled the main bot's event loop for ~0.9 s at the top of each hour (ops audit 2026-11-22, L1).
 * Never throws: each result is { status: 'fulfilled', value } or { status: 'rejected', reason } like allSettled.
 */
export async function runStaggered(items, fn, { gapMs = 0, sleep = (ms) => new Promise(r => setTimeout(r, ms)), yieldFn = () => new Promise(r => setImmediate(r)) } = {}) {
    const out = [];
    let i = 0;
    for (const item of items || []) {
        if (i > 0 && gapMs > 0) await sleep(gapMs);
        await yieldFn();
        try { out.push({ status: 'fulfilled', value: await fn(item, i) }); } catch (reason) { out.push({ status: 'rejected', reason }); }
        i++;
    }
    return out;
}

/** Minutes past the hour for an hourly job, spread by a stable hash of its name (0..maxMinute). */
export function hourlyMinute(name, { maxMinute = 50, minMinute = 3 } = {}) {
    let h = 0;
    for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return minMinute + (h % (maxMinute - minMinute + 1));
}
