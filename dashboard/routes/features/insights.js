/**
 * Server insights and moderation accuracy, for the server's staff (2026-11-22).
 *
 *   GET /manage/:guildId/insights/data       heatmap in the server's timezone, busiest / quietest / dead channels,
 *                                            joins and leaves per week, retention cohorts (core/insights/insights-data.js)
 *   GET /manage/:guildId/mod-accuracy/data   detections by detector, automatic actions, reversals, signature catches,
 *                                            weekly trend (?days=30|90|180)
 *
 * The whole /manage/:guildId namespace is behind checkAuth + checkGuildAdmin (dashboard/server.js), and every query
 * is scoped to :guildId. Read-only; answers come from the nightly rollups (migration 495) plus the small moderation
 * tables, cached per server for 5 minutes. No member is named: counts only.
 */
import express from 'express';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { loadServerInsights, loadModAccuracy } from '../../../core/insights/insights-data.js';

const router = express.Router();
const CACHE_MS = 5 * 60_000;
const cache = new Map();   // `${kind}:${guildId}:${arg}` -> { at, promise }

function cached(key, make) {
    let hit = cache.get(key);
    if (!hit || Date.now() - hit.at > CACHE_MS) {
        if (cache.size > 500) cache.clear();
        hit = { at: Date.now(), promise: make() };
        cache.set(key, hit);
        hit.promise.catch(() => cache.delete(key));
    }
    return hit.promise;
}

/** The server's channels as plain rows (threads included when cached), for channelHealth(). */
export function channelRows(guild) {
    if (!guild?.channels?.cache) return [];
    const out = [];
    for (const c of guild.channels.cache.values()) {
        let viewable = true;
        try { viewable = c.viewable !== false; } catch { viewable = true; }
        out.push({ id: c.id, name: c.name, type: c.type, parentId: c.parentId || null, viewable, createdAt: c.createdTimestamp || null });
    }
    return out;
}

const validGuild = (id) => /^\d{17,20}$/.test(String(id));

router.get('/manage/:guildId/insights/data', async (req, res) => {
    const { guildId } = req.params;
    if (!validGuild(guildId)) return res.status(400).json({ error: 'Bad server id' });
    try {
        const client = global.botManager?.getClientForGuild?.(guildId) || req.app?.locals?.client;
        const guild = client?.guilds?.cache?.get(guildId) || null;
        // The stored value, not getGuildTimezone() (which answers 'UTC' for unset too): the page says whether one is set.
        const [[row]] = await pool.execute('SELECT timezone FROM guild_settings WHERE guild_id = ?', [guildId]).catch(() => [[null]]);
        const tz = row?.timezone || '';
        const data = await cached(`ins:${guildId}:${tz}`, () => loadServerInsights(pool, guildId, { channels: channelRows(guild), tz }));
        res.set('Cache-Control', 'no-store').json({ ...data, botSeesServer: !!guild });
    } catch (error) {
        logger.error('[Insights] server insights failed', { guildId, error: error.message });
        res.status(500).json({ error: 'Could not load the server insights' });
    }
});

const DAYS = new Set([30, 90, 180]);
router.get('/manage/:guildId/mod-accuracy/data', async (req, res) => {
    const { guildId } = req.params;
    if (!validGuild(guildId)) return res.status(400).json({ error: 'Bad server id' });
    const days = DAYS.has(Number(req.query.days)) ? Number(req.query.days) : 90;
    try {
        const data = await cached(`mod:${guildId}:${days}`, () => loadModAccuracy(pool, guildId, { days }));
        res.set('Cache-Control', 'no-store').json(data);
    } catch (error) {
        logger.error('[Insights] moderation accuracy failed', { guildId, error: error.message });
        res.status(500).json({ error: 'Could not load moderation accuracy' });
    }
});

export default router;
