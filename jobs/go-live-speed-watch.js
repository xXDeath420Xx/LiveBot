/*
 * Go-live speed alarm (2026-11-22).
 *
 * Every go-live post is recorded in feed_latency_ledger (kind 'live': the platform's started_at, when we saw it, when
 * Discord accepted our post; core/feeds/latency-ledger.js recordGoLive). Every 5 minutes this takes the posts of the
 * last 30 minutes per platform and, when a platform's p95 (stream start -> our post) is over its threshold with at
 * least GO_LIVE_MIN_SAMPLES posts, logs one warning line per platform:
 *   [GoLiveSpeed] p95 over threshold: twitch 3m 10s (limit 2m 0s, 14 posts in 30 min)
 * The Loki rule GoLiveSlow (ops/logging/rules/fake/log-alerts.yaml) sends it to #server-alerts. Thresholds:
 * core/insights/insights-logic.js GO_LIVE_P95_THRESHOLD_MS (Twitch 2 min, Kick 3 min, Rumble 10 min,
 * YouTube and TikTok 15 min, anything else 10 min). Stream starts over 6 h old (backlog) are left out, and so are
 * posts the re-announcement cooldown held back (note 'cooldown', 2026-11-23: one such post fired the alert) and catch-up
 * posts for streams that were live before we could announce them (note 'catchup', 2026-11-29: seven streamers added
 * while live for hours made the Twitch p95 332 min). Never throws.
 */
import cron from '../core/schedule.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { goLiveSpeed, BACKLOG_MS } from '../core/insights/insights-logic.js';
import { COOLDOWN_NOTE, CATCHUP_NOTE } from '../core/feeds/latency-ledger.js';

/** Ledger notes whose total_ms is not pipeline latency (held back, or live before we could announce). */
export const EXCLUDED_NOTES = [COOLDOWN_NOTE, CATCHUP_NOTE];

const LOG = '[GoLiveSpeed]';
export const WINDOW_MS = 30 * 60_000;

export const fmtDur = (ms) => {
    if (ms == null) return '-';
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
};

/** Posts of the window -> evaluation; logs the over-threshold lines. Returns the evaluation (tests). */
export async function checkGoLiveSpeed(db = pool, { now = Date.now(), log = logger } = {}) {
    try {
        const [rows] = await db.query(
            `SELECT platform, total_ms FROM feed_latency_ledger
              WHERE kind = 'live' AND status = 'sent' AND sent_ms >= ? AND sent_ms <= ? AND total_ms IS NOT NULL AND total_ms <= ?
                AND (note IS NULL OR note NOT IN (${EXCLUDED_NOTES.map(() => '?').join(', ')}))`,
            [now - WINDOW_MS, now, BACKLOG_MS, ...EXCLUDED_NOTES]);
        const res = goLiveSpeed(rows);
        for (const r of res.filter(x => x.over)) {
            log.warn(`${LOG} p95 over threshold: ${r.platform} ${fmtDur(r.p95)} (limit ${fmtDur(r.threshold)}, ${r.n} posts in 30 min)`,
                { category: 'streams', platform: r.platform, p95_ms: r.p95, p50_ms: r.p50, threshold_ms: r.threshold, n: r.n });
        }
        return res;
    } catch (err) {
        if (err?.code !== 'ER_NO_SUCH_TABLE') log.warn(`${LOG} check failed: ${err.message}`, { category: 'streams' });
        return null;
    }
}

let task = null;
export function startGoLiveSpeedWatch() {
    if (task) return;
    task = cron.schedule('*/5 * * * *', () => checkGoLiveSpeed(), { name: 'go-live-speed', timezone: 'UTC' });
}
export function stopGoLiveSpeedWatch() { task?.stop(); task = null; }
