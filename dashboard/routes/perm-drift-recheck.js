/**
 * "Re-check now" on the server overview's permission banner (dashboard/views/partials/manage/_perm-drift-banner.ejs).
 *
 * POST /manage/:guildId/perm-drift/recheck runs the permission-drift check for that server at once through the bot
 * that serves it (core/perm-drift-recheck.js; over the bot bridge from this process) with notify: false, so nothing
 * is posted in the server and nobody is DMed. At most once per 30 seconds per server: a second press answers 429
 * with how long to wait. The automatic re-check after a save is wired in dashboard/server.js.
 */
import logger from '../../utils/logger.js';
import { recheckNow, createCooldown, BUTTON_COOLDOWN_MS } from '../../core/perm-drift-recheck.js';

export const RECHECK_PATH = '/perm-drift/recheck';

/** The JSON the banner script reads: when it ran and what it found. */
export function summarise(state) {
    const problems = Array.isArray(state?.problems) ? state.problems : [];
    return { checkedAt: state?.checkedAt || null, total: problems.length, problems: problems.slice(0, 20).map((p) => ({ key: p.key, text: p.text, fix: p.fix })) };
}

export function createRecheckHandler({ run = recheckNow, cooldown = createCooldown(BUTTON_COOLDOWN_MS), log = logger } = {}) {
    return async function recheckHandler(req, res) {
        const guildId = String(req.params.guildId || '');
        if (!/^\d{17,20}$/.test(guildId)) return res.status(400).json({ ok: false, error: 'Unknown server.' });
        const slot = cooldown.take(guildId);
        if (!slot.ok) {
            const seconds = Math.ceil(slot.retryAfterMs / 1000);
            res.set('Retry-After', String(seconds));
            return res.status(429).json({ ok: false, retryAfter: seconds, error: `Checked moments ago. Try again in ${seconds} s.` });
        }
        try {
            const r = await run(guildId);
            if (!r?.ok || !r.state) {
                log.warn(`[PermDrift] re-check button for ${guildId} did not run: ${r?.error || 'no result'}`);
                return res.status(503).json({ ok: false, error: 'The bot could not check this server right now. Try again in a minute.' });
            }
            return res.json({ ok: true, ...summarise(r.state) });
        } catch (err) {
            log.warn(`[PermDrift] re-check button for ${guildId} failed: ${err.message}`);
            return res.status(503).json({ ok: false, error: 'The bot could not check this server right now. Try again in a minute.' });
        }
    };
}

export function registerPermDriftRoutes(app, { checkAuth, checkGuildAdmin }) {
    app.post(`/manage/:guildId${RECHECK_PATH}`, checkAuth, checkGuildAdmin, createRecheckHandler());
}
