/**
 * POST /manage/:guildId/bump-reminder   the "Bump reminder" form of the Reminders page (core/bump-reminder.js).
 * Mounted behind checkAuth and checkGuildAdmin (dashboard/server.js).
 */
import express from 'express';
import logger from '../../../utils/logger.js';
import { saveBumpReminder } from '../../../core/bump-reminder.js';

const router = express.Router({ mergeParams: true });

router.post('/bump-reminder', async (req, res) => {
    const back = (query) => res.redirect(`/manage/${req.params.guildId}?page=reminders&${query}`);
    try {
        const refused = await saveBumpReminder({ guild: req.guildObject, userId: req.user.id, body: req.body || {} });
        return back(refused ? `error=${encodeURIComponent(refused)}` : 'success=saved');
    } catch (err) {
        logger.error('[BumpReminder] saving failed', { error: err.message, guildId: req.params.guildId });
        return back('error=failed');
    }
});

export default router;
