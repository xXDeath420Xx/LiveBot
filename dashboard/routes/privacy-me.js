/*
 * /privacy/me (2026-12-21): the website twin of the bot's /privacy command for someone signed in with Discord. The
 * logic is core/privacy-manager.js, the same functions /privacy uses, with the same cooldowns and the same records in
 * privacy_actions_log and user_consents. Viewers with no CertiFried account use /privacy/viewer instead.
 *
 *   GET  /privacy/me            the page: what is switched on, last export/delete, the actions (sign-in button when signed out)
 *   GET  /privacy/me/export     JSON download of everything held (once a day, like /privacy export)
 *   POST /privacy/me/settings   { message_logging: 'keep'|'stop', leaderboards: 'show'|'hide' } (CSRF; rate limited)
 *   POST /privacy/me/delete     { confirm: 'DELETE' } (CSRF; once an hour, like /privacy delete)
 *
 * The opt-out reaches the bot processes at once through the cache bus (core/privacy-settings.js), so a message the bot
 * is holding to write is dropped too. Tested in tests/privacy-me.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';

const LOG = '[PrivacyMe]';
const SNOWFLAKE = /^\d{17,20}$/;

const waitText = (seconds) => {
    const s = Math.max(0, Math.ceil(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.max(1, Math.ceil((s % 3600) / 60));
    return h ? `${h} h ${m} min` : `${m} min`;
};

/**
 * deps.manager: { getStatus, buildExport, setOptOut, deleteUserData, secondsSinceLast, KEPT_CATEGORIES,
 * EXPORT_COOLDOWN_SECONDS, DELETE_COOLDOWN_SECONDS } (core/privacy-manager.js); limits false turns the rate limits off.
 */
export function createPrivacyMeRouter({ manager, now = () => Date.now(), limits = true } = {}) {
    const router = express.Router();
    const lim = (windowMs, max) => (limits ? rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, message: 'Too many tries. Wait a few minutes.' }) : (req, res, next) => next());
    const exportLimiter = lim(60 * 60_000, 6);
    const deleteLimiter = lim(60 * 60_000, 6);
    const settingsLimiter = lim(60 * 60_000, 30);
    const form = express.urlencoded({ extended: false, limit: '4kb' });
    const deleting = new Set();

    const userOf = (req) => (SNOWFLAKE.test(String(req.user?.id || '')) ? String(req.user.id) : null);
    const flash = (req, value) => { if (req.session) req.session.privacyMeFlash = value; };

    function render(req, res, locals = {}) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.render('privacy-me', {
            user: req.user || null, signedIn: !!userOf(req), status: null, kept: manager.KEPT_CATEGORIES || [],
            message: null, error: null, deletedRows: null, ...locals,
        });
    }

    router.get('/privacy/me', async (req, res) => {
        const userId = userOf(req);
        const f = req.session?.privacyMeFlash || null;
        if (req.session) delete req.session.privacyMeFlash;
        if (!userId) return render(req, res);
        try {
            const s = await manager.getStatus(userId);
            const status = {
                messageLogging: Number(s.settings?.opt_out_message_logging) ? 'stop' : 'keep',
                leaderboards: Number(s.settings?.opt_out_leaderboards) ? 'hide' : 'show',
                lastExport: s.lastExport, lastDelete: s.lastDelete, goLive: s.goLive || [],
            };
            return render(req, res, { status, message: f?.message || null, error: f?.error || null, deletedRows: f?.deletedRows ?? null });
        } catch (err) {
            logger.warn(`${LOG} status failed`, { error: err?.message });
            return render(req, res, { error: 'Your settings could not be read just now. Try again in a minute.' });
        }
    });

    router.get('/privacy/me/export', exportLimiter, async (req, res) => {
        const userId = userOf(req);
        if (!userId) return res.redirect('/privacy/me');
        try {
            const ago = await manager.secondsSinceLast(userId, 'export');
            if (ago !== null && ago < manager.EXPORT_COOLDOWN_SECONDS) {
                flash(req, { error: `You can download your data once a day. Try again in ${waitText(manager.EXPORT_COOLDOWN_SECONDS - ago)}.` });
                return res.redirect(303, '/privacy/me');
            }
            const { buffer, summary } = await manager.buildExport(userId);
            logger.info(`${LOG} export`, { tables: summary?.tables, rows: summary?.rows });
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="certifried-discord-data-${new Date(now()).toISOString().slice(0, 10)}.json"`);
            return res.send(buffer);
        } catch (err) {
            logger.error(`${LOG} export failed`, { error: err?.message });
            flash(req, { error: 'The download could not be made just now. Try again in a minute, or use /privacy export with the bot.' });
            return res.redirect(303, '/privacy/me');
        }
    });

    router.post('/privacy/me/settings', settingsLimiter, form, async (req, res) => {
        const userId = userOf(req);
        if (!userId) return res.redirect(303, '/privacy/me');
        const wantMsg = req.body?.message_logging === 'stop' ? true : req.body?.message_logging === 'keep' ? false : null;
        const wantLb = req.body?.leaderboards === 'hide' ? true : req.body?.leaderboards === 'show' ? false : null;
        if (wantMsg === null || wantLb === null) return res.redirect(303, '/privacy/me');
        try {
            const s = await manager.getStatus(userId);
            const changes = [];
            if (!!Number(s.settings?.opt_out_message_logging) !== wantMsg) changes.push(['message-logging', wantMsg]);
            if (!!Number(s.settings?.opt_out_leaderboards) !== wantLb) changes.push(['leaderboards', wantLb]);
            let purged = 0;
            for (const [what, optOut] of changes) {
                const r = await manager.setOptOut(userId, what, optOut);
                purged += Number(r?.purgedMessages || 0);
            }
            logger.info(`${LOG} settings`, { changed: changes.map(([w, o]) => `${w}:${o ? 'out' : 'in'}`) });
            const message = !changes.length ? 'Nothing changed.'
                : `Saved.${changes.some(([w, o]) => w === 'message-logging' && o) ? ` The bot no longer keeps copies of your messages${purged ? `, and the ${purged} it had are deleted` : ''}.` : ''}`;
            flash(req, { message });
        } catch (err) {
            logger.error(`${LOG} settings failed`, { error: err?.message });
            flash(req, { error: 'Your choice was not saved. Try again in a minute.' });
        }
        return res.redirect(303, '/privacy/me');
    });

    router.post('/privacy/me/delete', deleteLimiter, form, async (req, res) => {
        const userId = userOf(req);
        if (!userId) return res.redirect(303, '/privacy/me');
        if (String(req.body?.confirm || '').trim() !== 'DELETE') {
            flash(req, { error: 'Type DELETE in the box to confirm.' });
            return res.redirect(303, '/privacy/me');
        }
        if (deleting.has(userId)) {
            flash(req, { error: 'Your deletion is already running.' });
            return res.redirect(303, '/privacy/me');
        }
        try {
            const ago = await manager.secondsSinceLast(userId, 'delete');
            if (ago !== null && ago < manager.DELETE_COOLDOWN_SECONDS) {
                flash(req, { error: `Your data was deleted a moment ago. You can do it again in ${waitText(manager.DELETE_COOLDOWN_SECONDS - ago)}.` });
                return res.redirect(303, '/privacy/me');
            }
            deleting.add(userId);
            const result = await manager.deleteUserData(userId);
            const failed = Array.isArray(result?.failed) ? result.failed.length : 0;
            logger.info(`${LOG} delete`, { rows: result?.rows, failed });
            flash(req, failed
                ? { error: `Deleted ${result.rows || 0} row(s), but ${failed} table(s) could not be cleared. This was logged; try again later or email support@certifriedmultitool.com.` }
                : { message: 'Done. Your data is deleted.', deletedRows: Number(result?.rows || 0) });
        } catch (err) {
            logger.error(`${LOG} delete failed`, { error: err?.message });
            flash(req, { error: 'The delete did not finish. Try again, or email support@certifriedmultitool.com.' });
        } finally {
            deleting.delete(userId);
        }
        return res.redirect(303, '/privacy/me');
    });

    return router;
}

/** Mounted by dashboard/server.js: loads core/privacy-manager.js on the first /privacy/me request. */
const lazy = express.Router();
let live = null;
lazy.use((req, res, next) => {
    if (req.path !== '/privacy/me' && !req.path.startsWith('/privacy/me/')) return next();
    if (!live) live = import('../../core/privacy-manager.js').then((m) => createPrivacyMeRouter({ manager: m })).catch((err) => { live = null; throw err; });
    live.then((r) => r(req, res, next)).catch((err) => {
        logger.error(`${LOG} could not start`, { error: err?.message });
        next(err);
    });
});

export default lazy;
