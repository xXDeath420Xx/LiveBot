/**
 * The streamers a member asked to be told about ("Tell me next time" under go-live posts, core/go-live-pings.js), for the Settings page.
 * Signed in only (routes/api/index.js); everybody reaches their own choices and nobody else's.
 *
 *   GET    /api/me/go-live-pings                         { choices: [{ guildId, guildName, streamerId, name, platform, on }] }
 *   DELETE /api/me/go-live-pings/:guildId/:streamerId    take one back
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { choicesOf, forgetTellMe } from '../../../../core/go-live-pings.js';

const router = express.Router();

router.get('/', async (req, res) => {
    try {
        res.json({ choices: await choicesOf(req.user.id) });
    } catch (err) {
        logger.error(`[API go-live-pings] list failed: ${err.message}`);
        res.status(500).json({ error: 'Your choices could not be loaded. Try again in a minute.' });
    }
});

router.delete('/:guildId/:streamerId', async (req, res) => {
    const { guildId, streamerId } = req.params;
    if (!/^\d{17,20}$/.test(guildId) || !/^\d{1,18}$/.test(streamerId)) return res.status(400).json({ error: 'That is not one of your choices.' });
    try {
        await forgetTellMe({ userId: req.user.id, guildId, streamerId });
        res.json({ success: true });
    } catch (err) {
        logger.error(`[API go-live-pings] remove failed: ${err.message}`);
        res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
    }
});

export default router;
