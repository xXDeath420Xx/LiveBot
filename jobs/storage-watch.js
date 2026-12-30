/*
 * Message-store size alarm (2026-11-22).
 *
 * message_logs keeps copies with no time limit since migration 488, so it only grows (about 2 GB a year
 * expected). Once a day, and 5 minutes after start, this measures the message tables and, past the limit,
 * logs one error line:
 *   [StorageWatch] Message store over limit: <size> GB (limit 20 GB)
 * The Loki rule MessageStoreLarge (ops/logging/rules/fake/log-alerts.yaml) sends it to #server-alerts.
 * Below the limit it logs the size at info level, so the trend is visible in Grafana. Never throws.
 * Either line carries `topWriters`: the 5 servers that wrote the most (rows and text) in the last 7 days, from the
 * nightly rollup guild_write_volume_daily (migration 495; the owner console's Platform metrics page lists 20).
 */
import cron from '../core/schedule.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { loadTopWriters } from '../core/insights/insights-data.js';
import { fmtBytes } from '../core/insights/insights-logic.js';
import { startMetricsRollup, stopMetricsRollup } from './metrics-rollup.js';
import { startGoLiveSpeedWatch, stopGoLiveSpeedWatch } from './go-live-speed-watch.js';

export const LIMIT_BYTES = 20 * 1024 ** 3;
// Every table that holds message copies. A name that does not exist (yet) is simply not counted.
export const MESSAGE_TABLES = ['message_logs', 'message_revisions', 'message_log_revisions', 'message_attachments'];

/** Pure: rows from information_schema -> { totalBytes, tables, over }. */
export function assess(rows, limit = LIMIT_BYTES) {
    const tables = (rows || []).map(r => ({
        name: r.name,
        bytes: (Number(r.dataBytes) || 0) + (Number(r.indexBytes) || 0),
        approxRows: Number(r.approxRows) || 0,
    }));
    const totalBytes = tables.reduce((n, t) => n + t.bytes, 0);
    return { totalBytes, tables, over: totalBytes >= limit };
}

export const gb = (bytes) => (bytes / 1024 ** 3).toFixed(2);

/** Pure: top writers -> "Name (id) 12.3 MB/4567 rows; ..." for the log line. */
export function describeTopWriters(top) {
    return (top || []).map(t => `${t.name ? `${String(t.name).slice(0, 40)} ` : ''}(${t.guild_id}) ${fmtBytes(t.bytes)}/${t.rows}rows`).join('; ');
}

async function topWritersDetail(db) {
    try {
        const w = await loadTopWriters(db, { days: 7, n: 5 });
        return w.top.length ? describeTopWriters(w.top) : 'none rolled up yet';
    } catch (error) {
        return `unavailable (${error.code || error.message})`;
    }
}

export async function checkMessageStore(db = pool, limit = LIMIT_BYTES) {
    try {
        const [rows] = await db.query(
            `SELECT TABLE_NAME AS name, TABLE_ROWS AS approxRows, DATA_LENGTH AS dataBytes, INDEX_LENGTH AS indexBytes
               FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
            [MESSAGE_TABLES]);
        const result = assess(rows, limit);
        const detail = { category: 'storage', totalGb: gb(result.totalBytes), limitGb: gb(limit),
            tables: result.tables.map(t => `${t.name}=${gb(t.bytes)}GB/${t.approxRows}rows`).join(' '),
            topWriters: await topWritersDetail(db) };
        if (result.over) {
            logger.error(`[StorageWatch] Message store over limit: ${gb(result.totalBytes)} GB (limit ${gb(limit)} GB)`, detail);
        } else {
            logger.info(`[StorageWatch] Message store size: ${gb(result.totalBytes)} GB (limit ${gb(limit)} GB)`, detail);
        }
        return result;
    } catch (error) {
        logger.warn(`[StorageWatch] Could not measure the message store: ${error.message}`, { category: 'storage' });
        return null;
    }
}

let task = null;
let first = null;
export function startStorageWatch() {
    if (task) return;
    task = cron.schedule('17 6 * * *', () => checkMessageStore(), { name: 'storage-watch', timezone: 'UTC' });
    first = setTimeout(() => { checkMessageStore(); }, 5 * 60_000);
    first.unref?.();
    // The nightly insight rollups (they feed topWriters above) and the go-live speed alarm start with this job.
    startMetricsRollup();
    startGoLiveSpeedWatch();
}
export function stopStorageWatch() {
    task?.stop(); task = null;
    clearTimeout(first); first = null;
    stopMetricsRollup();
    stopGoLiveSpeedWatch();
}
