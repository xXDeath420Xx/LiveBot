/*
 * Bounded queues for the heavy per-message checks (data-handling work, 2026-11-22): image OCR
 * (core/scam-image-ocr.js), the AI moderation model calls (core/ai-moderation.js classify) and the AI screening of a
 * message as a whole (core/ai-moderation.js screenMessage). Before this, every message started its checks at once
 * and nothing limited how many were in flight; a burst (a raid, a busy stream chat) piled work onto the event loop,
 * the tesseract worker and the local models without limit.
 *
 * In process, per process, on purpose (not Redis): the limits protect THIS process's event loop and memory, and the
 * per-channel order is a per-process property (a channel's messages arrive at the process whose bot serves it). The
 * shared resources behind them (the tesseract worker is per process; the model servers have their own per-minute
 * budget in ai-moderation) do not need a cross-process lock, and a Redis round trip per message would add latency and
 * a new way to fail to the moderation path. Three bot processes x the limits below is the bound for the whole server.
 *
 *   createHeavyQueue({ name, concurrency, maxDepth, lowDepth, maxWaitMs })
 *   q.run(fn, { key, low })   → fn's result; or rejects with a HeavySkip when the queue sheds the job
 *
 *   key        jobs with the same key run one at a time in the order they were submitted (a channel id: verdicts
 *              in order per channel); jobs with different keys run side by side up to `concurrency`
 *   low        low-priority work is shed first: refused when `lowDepth` jobs are already waiting
 *   maxDepth   nothing more is accepted past this many waiting jobs (shed, counted, logged by the caller)
 *   maxWaitMs  a job that waited longer than this when its turn comes is shed instead of run (its message is old)
 *
 * Metrics: q.take() → { depth, depth_max, running, started, waits_p50_ms, waits_p95_ms, waits_max_ms, shed_low,
 * shed_full, shed_stale } for the minute (and resets the counters), logged on the "[PerfMetrics] minute" line as
 * heavyq_<name>_<key> (core/perf/perf-metrics.js registerPerfSource, registered by registerHeavyQueueMetrics()).
 */

export class HeavySkip extends Error {
    constructor(queue, reason) {
        super(`${queue}: ${reason}`);
        this.name = 'HeavySkip';
        this.queue = queue;
        this.reason = reason;          // 'low_priority' | 'full' | 'stale'
    }
}

export function createHeavyQueue({ name, concurrency = 4, maxDepth = 200, lowDepth = 50, maxWaitMs = 60_000, now = () => Date.now() } = {}) {
    const waiting = [];                // { fn, key, low, at, resolve, reject }
    const busyKeys = new Set();
    let running = 0;
    let waits = [];
    const c = { started: 0, shed_low: 0, shed_full: 0, shed_stale: 0, depth_max: 0 };

    function pump() {
        for (let i = 0; i < waiting.length && running < concurrency;) {
            const job = waiting[i];
            if (job.key != null && busyKeys.has(job.key)) { i++; continue; }
            waiting.splice(i, 1);
            const waited = now() - job.at;
            if (waited > maxWaitMs) {
                c.shed_stale++;
                job.reject(new HeavySkip(name, 'stale'));
                continue;
            }
            if (waits.length < 20_000) waits.push(waited);
            running++;
            c.started++;
            if (job.key != null) busyKeys.add(job.key);
            // The slot and the key are free before the caller resumes, then the next job starts.
            const release = () => { running--; if (job.key != null) busyKeys.delete(job.key); };
            Promise.resolve().then(job.fn).then(
                (v) => { release(); job.resolve(v); pump(); },
                (e) => { release(); job.reject(e); pump(); });
        }
    }

    function run(fn, { key = null, low = false } = {}) {
        if (waiting.length >= maxDepth) { c.shed_full++; return Promise.reject(new HeavySkip(name, 'full')); }
        if (low && waiting.length >= lowDepth) { c.shed_low++; return Promise.reject(new HeavySkip(name, 'low_priority')); }
        return new Promise((resolve, reject) => {
            waiting.push({ fn, key: key == null ? null : String(key), low, at: now(), resolve, reject });
            c.depth_max = Math.max(c.depth_max, waiting.length);
            pump();
        });
    }

    function take() {
        const s = [...waits].sort((a, b) => a - b);
        const p = (q) => (s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : 0);
        const out = { depth: waiting.length, running, ...c, waits_p50_ms: p(0.5), waits_p95_ms: p(0.95), waits_max_ms: s.length ? s[s.length - 1] : 0 };
        waits = [];
        c.started = 0; c.shed_low = 0; c.shed_full = 0; c.shed_stale = 0; c.depth_max = waiting.length;
        return out;
    }

    return {
        name, run, take,
        get depth() { return waiting.length; },
        get running() { return running; },
        limits: { concurrency, maxDepth, lowDepth, maxWaitMs },
    };
}

// ── the shared queues, one set per process ───────────────────────────────────
// Limits per process. env overrides (HEAVYQ_<NAME>_CONCURRENCY etc.) for tuning without a code change.
function envInt(key, dflt) {
    const v = Number.parseInt(process.env[key] ?? '', 10);
    return Number.isFinite(v) && v > 0 ? v : dflt;
}
function make(name, d) {
    const N = name.toUpperCase();
    return createHeavyQueue({
        name,
        concurrency: envInt(`HEAVYQ_${N}_CONCURRENCY`, d.concurrency),
        maxDepth: envInt(`HEAVYQ_${N}_MAX_DEPTH`, d.maxDepth),
        lowDepth: envInt(`HEAVYQ_${N}_LOW_DEPTH`, d.lowDepth),
        maxWaitMs: envInt(`HEAVYQ_${N}_MAX_WAIT_MS`, d.maxWaitMs),
    });
}

/** Whole-message AI screening, keyed by channel (verdicts in order per channel). Edits are low priority. */
export const screenQueue = make('screen', { concurrency: 16, maxDepth: 600, lowDepth: 150, maxWaitMs: 120_000 });
/** Model calls (triage / escalation / cloud) from every caller of classify(). */
export const classifyQueue = make('classify', { concurrency: 4, maxDepth: 300, lowDepth: 80, maxWaitMs: 90_000 });
/** Image OCR + QR: one tesseract worker per process, so one at a time (as before), now with a bounded wait. */
export const ocrQueue = make('ocr', { concurrency: 1, maxDepth: 60, lowDepth: 12, maxWaitMs: 45_000 });

const ALL = [screenQueue, classifyQueue, ocrQueue];

/** The heavyq_* numbers for the per-minute perf line. */
export function takeHeavyQueueStats() {
    const out = {};
    for (const q of ALL) for (const [k, v] of Object.entries(q.take())) out[`${q.name}_${k}`] = v;
    return out;
}

let registered = false;
/** Register the heavyq_* source on the per-minute perf line (once per process). */
export async function registerHeavyQueueMetrics() {
    if (registered) return;
    registered = true;
    try {
        const { registerPerfSource } = await import('./perf/perf-metrics.js');
        registerPerfSource('heavyq', takeHeavyQueueStats);
    } catch { registered = false; }
}
