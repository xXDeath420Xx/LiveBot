/**
 * The monthly round-up on the Streamers page (partials/manage/_stream-roundup.ejs). Mounted at
 * /api/guilds/:guildId/stream-roundup, behind apiCheckAuth and apiCheckGuildAdmin. Everything is core/stream-roundup.js's.
 *
 *   GET /          { zone, last }   the server's timezone, and a sentence about the last post
 *
 * What the next one looks like and when it comes: core/post-previews/stream-roundup.js.
 *
 * The settings are the `stream-roundup` spec, saved through /feature-config/stream-roundup.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { roundupStatus } from '../../../../core/stream-roundup.js';

const router = express.Router({ mergeParams: true });

router.get('/', async (req, res) => {
    try {
        res.json({ success: true, ...await roundupStatus(req.params.guildId) });
    } catch (error) {
        logger.error('[API stream-roundup] status failed', { guildId: req.params.guildId, error: error.message });
        res.status(500).json({ error: 'The round-up could not be loaded.' });
    }
});

export default router;
