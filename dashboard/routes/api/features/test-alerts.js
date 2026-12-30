/**
 * "Send a test alert" on the protection pages (core/test-alerts.js; the same as /server test-alert).
 *
 * POST /api/guilds/:guildId/test-alerts/:protection/test   { channel }  channel: what the page's channel select shows, so a
 *      choice that is not saved yet is noticed -> { ok, warn, text }
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { TESTS, sendTest } from '../../../../core/test-alerts.js';

const router = express.Router({ mergeParams: true });
const last = new Map();   // guild:protection -> when: a double click posts one

router.post('/:protection/test', async (req, res) => {
    const { guildId, protection } = req.params;
    try {
        if (!Object.hasOwn(TESTS, protection)) return res.status(404).json({ error: 'There is no test for that.' });
        const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId);
        if (!guild) return res.status(503).json({ error: 'The bot cannot see this server right now. Try again in a minute.' });
        const key = `${guildId}:${protection}`;
        const now = Date.now();
        if (now - (last.get(key) ?? 0) < 5000) return res.status(429).json({ error: 'Wait a few seconds before you send another test.' });
        last.set(key, now);
        if (last.size > 2000) last.clear();
        const { channel } = req.body || {};
        res.json(await sendTest(guild, protection, { by: req.user.id, channel }));
    } catch (error) {
        logger.error(`[API test alert ${protection}] ${error.message}`);
        res.status(500).json({ error: 'Could not send the test. Try again in a minute.' });
    }
});

export default router;
