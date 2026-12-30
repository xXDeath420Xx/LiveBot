/**
 * The server's own message patterns — `/api/guilds/:guildId/message-patterns` (AutoMod page, _own-patterns.ejs).
 *
 *   GET                    every pattern with how often it was right and wrong
 *   POST                   { type, pattern, action, reason }
 *   POST   /:id/switch     { on }
 *   POST   /:id/mistake    it caught something it should not have
 *   DELETE /:id
 *
 * The same functions as /protection spam pattern-add and the others (core/advanced-automod-manager.js); core/automod-patterns.js refuses
 * an expression that could hold the bot up or that fits every message.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { addPattern, listPatterns, markPatternFalsePositive, removePattern, setPatternEnabled } from '../../../../core/advanced-automod-manager.js';
import { requireLiveAccess } from '../../../services/live-access.js';

const router = express.Router({ mergeParams: true });
const route = (run) => async (req, res) => {
    try { await run(req, res, req.guildObject.id); } catch (error) {
        logger.error(`[API message-patterns] ${req.method} ${req.path} in ${req.guildObject?.id}: ${error.message}`, { stack: error.stack });
        if (!res.headersSent) res.status(500).json({ error: 'That did not work. Try again in a moment.' });
    }
};
const GONE = 'That pattern is gone already. Load the page again.';
/** For one pattern: what is done with it and, when it was there, how that reads. */
const one = (work, message, summary) => route(async (req, res, guildId) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || !await work(guildId, id, req)) return res.status(404).json({ error: GONE });
    res.locals.changeSummary = summary(id, req);
    return res.json({ message: message(req) });
});

router.get('/', route(async (_req, res, guildId) => {
    const rows = await listPatterns(guildId);
    res.json({ patterns: rows.map((p) => ({
        id: p.id, type: p.pattern_type, pattern: p.pattern, action: p.action, reason: p.reason || null, on: !!Number(p.enabled), why: p.disabled_reason || null,
        right: Number(p.true_positives) || 0, wrong: Number(p.false_positives) || 0, last: p.last_hit_at ?? null,
    })) });
}));
router.post('/', requireLiveAccess, route(async (req, res, guildId) => {
    const b = req.body ?? {};
    const out = await addPattern(guildId, String(b.type ?? ''), b.pattern, String(b.action || 'delete'), String(b.reason ?? '').trim() || null, req.user.id);
    if (!out.ok) return res.status(400).json({ error: out.error.replace(/`/g, '') });
    res.locals.changeSummary = `Added message pattern #${out.id} (${b.type}): ${out.value.slice(0, 120)}`;
    return res.json({ message: `Pattern #${out.id} counts for new messages from now on.` });
}));
router.post('/:id/switch', requireLiveAccess, one((guildId, id, req) => setPatternEnabled(guildId, id, !!req.body?.on, req.body?.on ? null : `Switched off by ${req.user.username}`),
    (req) => (req.body?.on ? 'It is on again.' : 'It is off. Its numbers are kept.'), (id, req) => `Switched message pattern #${id} ${req.body?.on ? 'on' : 'off'}`));
router.post('/:id/mistake', requireLiveAccess, one(markPatternFalsePositive, () => 'Counted as a mistake. Switch the pattern off or make it more exact when that happens again.', (id) => `Counted a mistake of message pattern #${id}`));
router.delete('/:id', requireLiveAccess, one(removePattern, () => 'Removed.', (id) => `Removed message pattern #${id}`));

export default router;
