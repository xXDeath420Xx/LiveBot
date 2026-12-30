/**
 * Owner console: platform metrics (2026-11-22). Super-admin only: it covers every server.
 *
 *   GET /super-admin/platform-metrics            the page
 *   GET /api/super-admin/platform-metrics?days=  7 | 30 (write-volume range)
 *
 *   Go-live speed   stream start (the platform's started_at) -> our Discord post, p50 / p95 per platform over the last
 *                   30 minutes, 24 hours, 7 and 30 days, from feed_latency_ledger (kind 'live'), plus a daily p95 per
 *                   platform. The thresholds are the ones jobs/go-live-speed-watch.js alerts on.
 *   Write volume    the 20 servers that wrote the most to message_logs and message_revisions (rows and text bytes),
 *                   from the nightly rollup guild_write_volume_daily (migration 495).
 *   Slow pages      which of our own pages and requests took longest in that range, per address pattern (core/page-times.js).
 */
import express from 'express';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { checkAuth, checkSuperAdmin } from '../middleware/auth.js';
import { loadGoLiveSpeed, loadTopWriters } from '../../core/insights/insights-data.js';
import { GO_LIVE_P95_THRESHOLD_MS, GO_LIVE_MIN_SAMPLES } from '../../core/insights/insights-logic.js';
import { loadPageTimes } from '../../core/page-times.js';

const router = express.Router();
const CACHE_MS = 60_000;
const cache = new Map();

function names() {
    const out = new Map();
    for (const c of global.botManager?.getAllClients?.() || []) {
        for (const g of c?.guilds?.cache?.values?.() || []) if (!out.has(g.id)) out.set(g.id, g.name);
    }
    return out;
}

export async function loadPlatformMetrics(db, { days = 7, now = Date.now(), guildNames = new Map() } = {}) {
    const [speed, writers, pages] = await Promise.all([loadGoLiveSpeed(db, { now }), loadTopWriters(db, { days, n: 20, names: guildNames, now }),
        loadPageTimes(db, { days, limit: 20 }).catch(() => null)]);   // null: migration 780 has not run
    return { now, speed, writers, pages, thresholds: GO_LIVE_P95_THRESHOLD_MS, minSamples: GO_LIVE_MIN_SAMPLES };
}

router.get('/super-admin/platform-metrics', checkAuth, checkSuperAdmin, (req, res) => {
    res.render('super-admin-platform-metrics', { user: req.user });
});

router.get('/api/super-admin/platform-metrics', checkAuth, checkSuperAdmin, async (req, res) => {
    const days = Number(req.query.days) === 30 ? 30 : 7;
    try {
        let hit = cache.get(days);
        if (!hit || Date.now() - hit.at > CACHE_MS || req.query.fresh === '1') {
            hit = { at: Date.now(), promise: loadPlatformMetrics(pool, { days, guildNames: names() }) };
            cache.set(days, hit);
            hit.promise.catch(() => cache.delete(days));
        }
        res.set('Cache-Control', 'no-store').json(await hit.promise);
    } catch (error) {
        logger.error('[PlatformMetrics] API error', { error: error.message });
        res.status(500).json({ error: 'Could not load platform metrics' });
    }
});

export default router;
