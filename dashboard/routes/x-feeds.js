/**
 * Owner console: X feeds (2026-11-23). Super-admin only: the X cookie fallback (core/feeds/x-fallback.js) and the
 * health of every tracked X account.
 *
 *   GET  /super-admin/x-feeds                     the page
 *   GET  /api/super-admin/x-feeds                 fallback status (never the cookie, not even masked), its rate budget,
 *                                                 and per account: last OK, failures in a row, last error, which source
 *                                                 served the last check (fxtwitter / x-web / rss / none)
 *   POST /api/super-admin/x-feeds/cookie          { auth_token, ct0, twid } -> { ok, savedAt }   (write-only; twid
 *                                                 alone adds it to the saved cookie)
 *   POST /api/super-admin/x-feeds/cookie/clear    forget the cookie, switch off
 *   POST /api/super-admin/x-feeds/enabled         { enabled } -> { ok, enabled }
 *   POST /api/super-admin/x-feeds/test            one fallback read of a tracked account -> { ok, result, handle }
 *                                                 (result is an error CLASS, never a message from X)
 *
 * SECURITY: the cookie arrives in a POST body, is sealed and stored by x-fallback.saveCookie, and appears in no
 * response, no log line and no error. Requests carry the page's CSRF token like every other owner-console form.
 */
import express from 'express';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { checkAuth, checkSuperAdmin, apiCheckSuperAdmin } from '../middleware/auth.js';
import * as xf from '../../core/feeds/x-fallback.js';

/** Every X account a server's X feed follows (twitter_feeds), lower case: Test now reads one of these. */
export async function trackedHandles(db = pool) {
    const out = new Set();
    try {
        const [rows] = await db.query('SELECT DISTINCT LOWER(TRIM(LEADING \'@\' FROM twitter_username)) AS u FROM twitter_feeds');
        for (const r of rows) if (r.u) out.add(r.u);
    } catch (err) { if (err.code !== 'ER_NO_SUCH_TABLE') throw err; }
    return [...out];
}

/** feed_source_health rows of the X accounts (last_source from migration 507; older schemas show it empty). */
export async function accountHealth(db = pool) {
    let rows = [];
    try {
        [rows] = await db.query(`SELECT source_key, label, last_ok_ms, last_fail_ms, consecutive_failures, last_error, is_down, last_source
                                   FROM feed_source_health WHERE platform = 'twitter' ORDER BY source_key`);
    } catch (err) {
        if (err.code === 'ER_BAD_FIELD_ERROR') {
            [rows] = await db.query(`SELECT source_key, label, last_ok_ms, last_fail_ms, consecutive_failures, last_error, is_down
                                       FROM feed_source_health WHERE platform = 'twitter' ORDER BY source_key`);
        } else if (err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }
    return rows.map(r => ({
        handle: String(r.source_key).replace(/^twitter:/, ''),
        lastOkAt: r.last_ok_ms ? new Date(Number(r.last_ok_ms)).toISOString() : null,
        lastFailAt: r.last_fail_ms ? new Date(Number(r.last_fail_ms)).toISOString() : null,
        failures: Number(r.consecutive_failures) || 0,
        lastError: r.last_error || null,
        down: !!Number(r.is_down),
        lastSource: r.last_source || null,
    }));
}

export function createXFeedsRouter({ db = pool, fallback = xf } = {}) {
    const router = express.Router();
    let lastTestAt = 0;

    router.get('/super-admin/x-feeds', checkAuth, checkSuperAdmin, (req, res) => {
        res.render('super-admin-x-feeds', { user: req.user });
    });

    router.get('/api/super-admin/x-feeds', apiCheckSuperAdmin, async (req, res) => {
        try {
            const [status, accounts, tracked] = await Promise.all([fallback.publicStatus(), accountHealth(db), trackedHandles(db)]);
            res.set('Cache-Control', 'no-store').json({ now: Date.now(), fallback: status, accounts, tracked });
        } catch (error) {
            logger.error('[XFeeds] state API error', { code: error.code || null });
            res.status(500).json({ error: 'Could not load X feed health' });
        }
    });

    router.post('/api/super-admin/x-feeds/cookie', apiCheckSuperAdmin, async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const r = await fallback.saveCookie({ authToken: req.body?.auth_token, ct0: req.body?.ct0, twid: req.body?.twid });
            if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
            logger.info('[XFeeds] X session cookie saved', { by: req.user?.id });
            return res.json({ ok: true, savedAt: r.savedAt });
        } catch (error) {
            logger.error('[XFeeds] cookie save failed', { code: error.code || null }); // no message: it could name the input
            return res.status(500).json({ ok: false, error: 'Could not save the cookie. Check the server logs.' });
        }
    });

    router.post('/api/super-admin/x-feeds/cookie/clear', apiCheckSuperAdmin, async (req, res) => {
        try {
            await fallback.clearCookie();
            logger.info('[XFeeds] X session cookie removed', { by: req.user?.id });
            return res.json({ ok: true });
        } catch (error) {
            logger.error('[XFeeds] cookie clear failed', { code: error.code || null });
            return res.status(500).json({ ok: false, error: 'Could not remove the cookie.' });
        }
    });

    router.post('/api/super-admin/x-feeds/enabled', apiCheckSuperAdmin, async (req, res) => {
        try {
            const on = req.body?.enabled === true || req.body?.enabled === 'true' || req.body?.enabled === 1;
            const r = await fallback.setEnabled(on);
            logger.info(`[XFeeds] fallback switched ${on ? 'on' : 'off'}`, { by: req.user?.id });
            return res.json(r);
        } catch (error) {
            logger.error('[XFeeds] switch failed', { code: error.code || null });
            return res.status(500).json({ ok: false, error: 'Could not change the switch.' });
        }
    });

    router.post('/api/super-admin/x-feeds/test', apiCheckSuperAdmin, async (req, res) => {
        if (Date.now() - lastTestAt < 20_000) return res.status(429).json({ ok: false, result: 'too_soon', error: 'Wait a few seconds between tests.' });
        lastTestAt = Date.now();
        try {
            const r = await fallback.testXFallback(await trackedHandles(db));
            return res.json({ ok: r.ok, result: r.result, handle: r.handle });
        } catch (error) {
            logger.error('[XFeeds] test failed', { code: error.code || null });
            return res.status(500).json({ ok: false, result: 'fallback_upstream_error' });
        }
    });

    return router;
}

export default createXFeedsRouter();
