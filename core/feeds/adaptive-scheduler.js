/*
 * Adaptive per-source polling with a bounded worker pool (feed-latency work, 2026-11-21).
 *
 * Polled sources (X through FxTwitter, TikTok through the resolvers) used to run on fixed crons (5 min),
 * every source at once. Here each source has its own next-due time:
 *   - live right now (the creator's stream is up): `min`            accounts post most while live
 *   - posted in the last `hotMs` (default 6 h): between min and base, faster the more recent the post
 *   - normal: `base`
 *   - quiet for `coldMs` (default 7 days): `max`
 *   - failing: base doubled per failure in a row, up to `max`
 * plus +/- 15 % jitter so sources never align into bursts. A tick (default every 5 s) runs the due sources
 * through runPool() with a fixed concurrency, so one slow source never holds up the rest and the provider
 * never sees more than `concurrency` requests from us at a time. stop() takes no further source, also of a round under way, and a process
 * that ends waits a moment for the checks that have begun (core/shutdown.js takeWork).
 */
import { takeWork } from '../shutdown.js';

/** Run fn over items with at most `limit` running at once, until stopped() says so. Resolves to allSettled-style results in order. */
export async function runPool(items, limit, fn, stopped = () => false) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length && !stopped()) {
            const i = next++;
            try { results[i] = { status: 'fulfilled', value: await fn(items[i], i) }; }
            catch (reason) { results[i] = { status: 'rejected', reason }; }
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
    return results;
}

/** Pure: the next poll interval (ms) for a source. */
export function nextInterval({ now = Date.now(), lastPostAt = null, live = false, failures = 0,
    min = 30_000, base = 120_000, max = 600_000, hotMs = 6 * 3600_000, coldMs = 7 * 86400_000 } = {}) {
    if (failures > 0) return Math.min(max, base * 2 ** Math.min(failures, 6));
    if (live) return min;
    const age = lastPostAt ? now - lastPostAt : Infinity;
    if (age < hotMs) {
        // linear from min (just posted) to base (hotMs ago)
        return Math.round(min + (base - min) * Math.max(0, age) / hotMs);
    }
    if (age > coldMs) return max;
    return base;
}

export function withJitter(ms, frac = 0.15, rand = Math.random) {
    return Math.max(1000, Math.round(ms * (1 - frac + 2 * frac * rand())));
}

/**
 * @param {object} o
 * @param {string} o.name                      log prefix
 * @param {() => Promise<Array<{key: string}>>} o.list   the sources (re-read every listTtlMs)
 * @param {(item) => Promise<{lastPostAt?: number, live?: boolean}|void>} o.run   one check; throw = failure
 * @param {(item, state) => number} o.interval  next interval for a source (use nextInterval)
 * @param {number} [o.concurrency=4]
 * @param {number} [o.tickMs=5000]
 * @param {number} [o.listTtlMs=60000]
 * @param {object} [o.log]
 * @param {() => number} [o.now]
 * @param {() => number} [o.rand]
 */
export function createAdaptivePoller(o) {
    const { name, list, run, interval, concurrency = 4, tickMs = 5000, listTtlMs = 60_000,
        log = console, now = () => Date.now(), rand = Math.random } = o;
    const state = new Map(); // key -> { nextAt, failures, lastPostAt, live, running, lastRunAt, lastMs }
    let items = [];
    let listedAt = 0;
    let timer = null;
    let ticking = false;
    let stopped = false;

    async function refresh(force = false) {
        if (!force && now() - listedAt < listTtlMs) return;
        try {
            items = await list();
            listedAt = now();
            const keys = new Set(items.map(i => i.key));
            for (const k of [...state.keys()]) if (!keys.has(k)) state.delete(k);
            for (const it of items) {
                if (!state.has(it.key)) {
                    // spread the first round over one tick-sized window per source so a restart is not a burst
                    state.set(it.key, { nextAt: now() + Math.floor(rand() * Math.min(15_000, tickMs * items.length)), failures: 0,
                        lastPostAt: it.lastPostAt ?? null, live: !!it.live, running: false });
                } else {
                    const st = state.get(it.key);
                    if (it.lastPostAt && (!st.lastPostAt || it.lastPostAt > st.lastPostAt)) st.lastPostAt = it.lastPostAt;
                    if (typeof it.live === 'boolean') {
                        // a source that just went live is due now
                        if (it.live && !st.live) st.nextAt = Math.min(st.nextAt, now());
                        st.live = it.live;
                    }
                }
            }
        } catch (err) {
            log.warn?.(`[${name}] listing sources failed: ${err.message}`);
        }
    }

    async function tick() {
        if (ticking) return;
        ticking = true;
        try {
            await refresh();
            const t = now();
            const due = items.filter(it => { const st = state.get(it.key); return st && !st.running && st.nextAt <= t; });
            if (!due.length) return;
            for (const it of due) state.get(it.key).running = true;
            await runPool(due, concurrency, async (it) => {
                const st = state.get(it.key) || {};
                const started = now();
                try {
                    const r = await takeWork(() => run(it));
                    st.failures = 0;
                    if (r?.lastPostAt && (!st.lastPostAt || r.lastPostAt > st.lastPostAt)) st.lastPostAt = r.lastPostAt;
                    if (typeof r?.live === 'boolean') st.live = r.live;
                } catch (err) {
                    st.failures = (st.failures || 0) + 1;
                    log.debug?.(`[${name}] ${it.key} failed (${st.failures} in a row): ${err.message}`);
                } finally {
                    st.running = false;
                    st.lastRunAt = now();
                    st.lastMs = st.lastRunAt - started;
                    st.nextAt = st.lastRunAt + withJitter(interval(it, st), 0.15, rand);
                }
            }, () => stopped);
            if (stopped) for (const it of due) { const st = state.get(it.key); if (st) st.running = false; }   // never begun: still due
        } finally {
            ticking = false;
        }
    }

    return {
        start() { stopped = false; if (!timer) { timer = setInterval(() => { tick().catch(() => {}); }, tickMs); timer.unref?.(); } },
        stop() { stopped = true; if (timer) clearInterval(timer); timer = null; },
        tick,
        /** Make a source due now (a push said it changed). Unknown keys are picked up at the next listing. */
        poke(key) { const st = state.get(key); if (st) st.nextAt = 0; else listedAt = 0; },
        state,
        refresh,
    };
}
