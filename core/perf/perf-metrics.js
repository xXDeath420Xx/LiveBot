/*
 * Event-loop lag and Discord command latency (feed-latency work, 2026-11-21).
 *
 * Once a minute one line goes to the log, which Loki ships and the Grafana dashboard "Logs: feed latency and Discord response" reads:
 *   [PerfMetrics] minute | Context: {"loop_p50_ms":..,"loop_p99_ms":..,"loop_max_ms":..,"elu":..,
 *        "cmd_n":..,"ack_p50_ms":..,"ack_p95_ms":..,"ack_max_ms":..,"slow_acks":..,"db_free":..,"db_queue":..}
 *
 *   loop_*   perf_hooks.monitorEventLoopDelay over the minute (how long a callback waited for the loop)
 *   elu      event-loop utilisation (0..1) over the minute
 *   ack_*    for every interaction (slash command, button, select, modal, autocomplete): the time from Discord
 *            creating it (its snowflake time) to our first answer (reply / deferReply / deferUpdate / update /
 *            showModal / respond). That is what the user waits for. Discord drops answers after 3 s.
 *   slow_acks  interactions answered after 2.5 s (close to Discord's 3 s limit)
 *   db_*     the shared MariaDB pool: free connections and queued requests at the moment of sampling
 *
 * Other modules add their own numbers with registerPerfSource(name, fn): fn() returns a flat object of numbers for
 * the minute (and resets its own counters); each key is logged as <name>_<key> (data-handling work, 2026-11-22):
 *   msgdb_*  utils/message-cache.js write-behind buffer: queued, saves (immediate), statements (INSERTs issued for
 *            message saves), batches, batch_rows, batch_max, fallbacks, dropped, failed, buffered
 *   heavyq_* core/heavy-queue.js: per queue (ocr, classify, screen) depth, max depth, waits, skipped work
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import logger from '../../utils/logger.js';
import { summarize } from '../feeds/latency-ledger.js';

const ACK_METHODS = ['reply', 'deferReply', 'deferUpdate', 'update', 'showModal', 'respond'];
const SLOW_ACK_MS = 2500;

let acks = [];
let slow = 0;
let histogram = null;
let lastElu = null;
let timer = null;
const sources = new Map();

/** Add numbers to the per-minute line. fn() → { key: number }; logged as `${name}_${key}`. A throwing source is skipped. */
export function registerPerfSource(name, fn) {
    if (typeof fn === 'function' && /^[a-z][a-z0-9]*$/.test(name)) sources.set(name, fn);
}

/** Record one first-answer time (ms). Exported for tests and for other entry points (text commands). */
export function recordAck(ms, kind = 'interaction') {
    if (!Number.isFinite(ms) || ms < 0 || ms > 15 * 60_000) return;
    if (acks.length < 20_000) acks.push(ms);
    if (ms > SLOW_ACK_MS) {
        slow++;
        logger.debug(`[PerfMetrics] slow first answer: ${Math.round(ms)} ms (${kind})`);
    }
}

/**
 * Wrap an interaction's answer methods so the first one records the ack time. Idempotent, never throws, and
 * the wrapped methods behave exactly as before (same arguments, same return value).
 */
export function instrumentInteraction(interaction, now = () => Date.now()) {
    try {
        if (!interaction || interaction.__cfAckTimed) return interaction;
        interaction.__cfAckTimed = true;
        const created = Number(interaction.createdTimestamp) || now();
        const kind = interaction.isChatInputCommand?.() ? 'slash' : interaction.isButton?.() ? 'button'
            : interaction.isAnySelectMenu?.() ? 'select' : interaction.isModalSubmit?.() ? 'modal'
            : interaction.isAutocomplete?.() ? 'autocomplete' : 'other';
        let done = false;
        for (const m of ACK_METHODS) {
            const orig = interaction[m];
            if (typeof orig !== 'function') continue;
            interaction[m] = function timedAck(...args) {
                if (!done) { done = true; recordAck(now() - created, kind); }
                return orig.apply(this, args);
            };
        }
    } catch { /* metrics never break an interaction */ }
    return interaction;
}

/** Pure-ish: the minute's numbers (and resets the counters). */
export function takeMinute({ pool = null } = {}) {
    const a = summarize(acks);
    const out = { cmd_n: a.n, ack_p50_ms: round(a.p50), ack_p95_ms: round(a.p95), ack_max_ms: round(a.max), slow_acks: slow };
    acks = []; slow = 0;
    if (histogram) {
        out.loop_p50_ms = round(histogram.percentile(50) / 1e6, 1);
        out.loop_p99_ms = round(histogram.percentile(99) / 1e6, 1);
        out.loop_max_ms = round(histogram.max / 1e6, 1);
        histogram.reset();
    }
    try {
        const elu = performance.eventLoopUtilization();
        if (lastElu) out.elu = round(performance.eventLoopUtilization(elu, lastElu).utilization, 3);
        lastElu = elu;
    } catch { /* older runtime */ }
    try {
        const p = pool?.pool || pool;
        if (p?._freeConnections) {
            out.db_all = p._allConnections?.length ?? null;
            out.db_free = p._freeConnections.length ?? null;
            out.db_queue = p._connectionQueue?.length ?? null;
        }
    } catch { /* internals moved */ }
    for (const [name, fn] of sources) {
        try {
            const extra = fn();
            for (const [k, v] of Object.entries(extra || {})) {
                if (typeof v === 'number' && Number.isFinite(v)) out[`${name}_${k}`] = round(v, 1);
            }
        } catch { /* a source never breaks the line */ }
    }
    return out;
}

const round = (v, d = 0) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

export function startPerfMetrics({ intervalMs = 60_000 } = {}) {
    if (timer || process.env.PERF_METRICS === '0') return;
    histogram = monitorEventLoopDelay({ resolution: 20 });
    histogram.enable();
    lastElu = performance.eventLoopUtilization();
    let pool = null;
    import('../../utils/db.js').then(m => { pool = m.default; }).catch(() => {});
    timer = setInterval(() => {
        try { logger.info('[PerfMetrics] minute', takeMinute({ pool })); } catch { /* never break the process */ }
    }, intervalMs);
    timer.unref?.();
}

export function stopPerfMetrics() {
    if (timer) clearInterval(timer);
    timer = null;
    histogram?.disable();
    histogram = null;
}

/** For tests. */
export function _resetPerf() { acks = []; slow = 0; }
