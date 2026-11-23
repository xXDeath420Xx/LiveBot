/**
 * Message lookup API — `GET /api/guilds/:guildId/message-lookup?q=<message id or link>`
 *
 * Gated by `apiCheckGuildAdmin` on the parent router (the same staff check as the Logging page: Manage Server, or a
 * bot-manager role of THIS server). core/message-lookup.js scopes every read to :guildId and refuses links to other
 * servers, so one server's staff can never read another server's messages. Read-only.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { lookupMessage } from '../../../../core/message-lookup.js';

const router = express.Router({ mergeParams: true });

router.get('/', async (req, res) => {
    const guildId = req.params.guildId;
    try {
        const result = await lookupMessage(guildId, String(req.query.q ?? '').slice(0, 300), { guild: req.guildObject || null });
        res.set('Cache-Control', 'no-store');
        if (!result.ok) {
            const status = result.code === 'not_found' ? 404 : 400;
            return res.status(status).json({ success: false, code: result.code, error: result.error, sentAt: result.sentAt || null });
        }
        res.json({ success: true, message: result.message });
    } catch (error) {
        logger.error('[MessageLookup] lookup failed', { guildId, error: error.message });
        res.status(500).json({ success: false, error: 'The lookup failed. Try again in a moment.' });
    }
});

export default router;
