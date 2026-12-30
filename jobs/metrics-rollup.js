/*
 * Nightly insight rollups (migration 495, core/insights/rollups.js).
 *
 *   nightly 02:35 UTC  every day not yet rolled up to yesterday (a first run backfills 90 days): the hourly message
 *                      heatmap, the per-channel day counts and the write volume; then the joins/leaves and retention
 *                      cohorts are rebuilt (200 days / 26 weeks)
 *   hourly :23         today so far for the three day rollups, so the pages are never more than an hour behind
 *   4 minutes after start: the nightly pass (catch-up after downtime), off the startup path
 *
 * One log line per pass ("[MetricsRollup] ..."); never throws. Tables missing (before the migration) = nothing done.
 */
import cron from '../core/schedule.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { rollupActivityHour, rollupChannelDay, rollupWriteVolume, rollupMemberFlow, getState, setState, daysToRun } from '../core/insights/rollups.js';

const LOG = '[MetricsRollup]';
const STATE = 'insights_days';
let nightly = null;
let hourly = null;
let bootTimer = null;
let running = null;

async function rollDay(db, day) {
    const a = await rollupActivityHour(db, day);
    const c = await rollupChannelDay(db, day);
    const w = await rollupWriteVolume(db, day);
    return a + c + w;
}

/** Days up to yesterday, then member flow. Returns a summary (tests call it with their own pool). */
export async function runNightly(db = pool, { now = Date.now() } = {}) {
    const t0 = Date.now();
    const days = daysToRun(await getState(db, STATE), { now });
    let rows = 0;
    for (const d of days) {
        rows += await rollDay(db, d);
        await setState(db, STATE, d);
    }
    const flow = await rollupMemberFlow(db, { now });
    await setState(db, 'member_flow', new Date(now).toISOString().slice(0, 10), `${flow.dailyRows} days, ${flow.weeklyRows} weeks`);
    const out = { days: days.length, rows, ...flow, ms: Date.now() - t0 };
    logger.info(`${LOG} rolled ${days.length} day(s) (${rows} row change(s)), member flow ${flow.dailyRows} day rows / ${flow.weeklyRows} cohort rows in ${out.ms} ms`, { category: 'insights', ...out });
    return out;
}

export async function runToday(db = pool, { now = Date.now() } = {}) {
    return rollDay(db, new Date(now).toISOString().slice(0, 10));
}

function guarded(fn, what) {
    return async () => {
        if (running) return running;
        running = (async () => {
            try { return await fn(); } catch (err) {
                if (err?.code !== 'ER_NO_SUCH_TABLE') logger.warn(`${LOG} ${what} failed: ${err.message}`, { category: 'insights' });
                return null;
            } finally { running = null; }
        })();
        return running;
    };
}
const nightlyPass = guarded(() => runNightly(), 'nightly rollup');
const todayPass = guarded(() => runToday(), 'today rollup');

export function startMetricsRollup() {
    if (nightly) return;
    nightly = cron.schedule('35 2 * * *', () => nightlyPass(), { name: 'metrics-nightly', timezone: 'UTC' });
    hourly = cron.schedule('23 * * * *', () => todayPass(), { name: 'metrics-today', timezone: 'UTC' });
    bootTimer = setTimeout(async () => { await nightlyPass(); await todayPass(); }, 4 * 60_000);
    bootTimer.unref?.();
    logger.info(`${LOG} scheduled (nightly 02:35 UTC, today hourly)`);
}

export function stopMetricsRollup() {
    nightly?.stop(); hourly?.stop();
    nightly = null; hourly = null;
    if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
}
