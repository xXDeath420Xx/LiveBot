/**
 * Short forms for moderation reasons — `/api/guilds/:guildId/mod-reasons` (Moderation page, _short-reasons.ejs).
 *
 *   GET               every short form with how often it was used
 *   PUT               { alias, reason } a new one, or another text for one that is there
 *   DELETE /:alias
 *
 * The same functions as /modreason (core/moderation-aliases.js).
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { add, list, remove } from '../../../../core/moderation-aliases.js';
import { requireLiveAccess } from '../../../services/live-access.js';

const router = express.Router({ mergeParams: true });
const route = (run) => async (req, res) => {
    try { await run(req, res, req.guildObject.id); } catch (error) {
        logger.error(`[API mod-reasons] ${req.method} ${req.path} in ${req.guildObject?.id}: ${error.message}`, { stack: error.stack });
        if (!res.headersSent) res.status(500).json({ error: 'That did not work. Try again in a moment.' });
    }
};

router.get('/', route(async (_req, res, guildId) => {
    res.json({ reasons: (await list(guildId)).map((r) => ({ alias: r.alias, reason: r.full_reason, uses: Number(r.uses) || 0, last: r.last_used_at ?? null })) });
}));
router.put('/', requireLiveAccess, route(async (req, res, guildId) => {
    const out = await add(guildId, req.body?.alias, req.body?.reason, req.user.id);
    if (!out.ok) return res.status(400).json({ error: out.error });
    res.locals.changeSummary = `The short reason "${out.row.alias}" says: ${out.row.full_reason.slice(0, 160)}`;
    return res.json({ message: `"${out.row.alias}" is written out as this reason from now on.` });
}));
router.delete('/:alias', requireLiveAccess, route(async (req, res, guildId) => {
    const out = await remove(guildId, req.params.alias);
    if (!out.ok || !out.removed) return res.status(404).json({ error: 'That short form is gone already. Load the page again.' });
    res.locals.changeSummary = `Removed the short reason "${req.params.alias}"`;
    return res.json({ message: 'Removed. Cases that used it keep their reason.' });
}));

export default router;
