/**
 * Self-promo page, "Links staff post themselves" (core/staff-live-forward.js). Mounted at /api/guilds/:guildId/staff-links.
 *
 *   GET /   { on, channels: [ids], roles: [ids] }
 *   PUT /   the same three; on needs at least one channel and one role
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { saveStaffLinkSettings, staffLinkSettings } from '../../../../core/staff-live-forward.js';

const router = express.Router({ mergeParams: true });

router.get('/', async (req, res) => {
    try {
        res.json(await staffLinkSettings(req.params.guildId));
    } catch (err) {
        logger.error(`[API staff-links] load failed: ${err.message}`);
        res.status(500).json({ error: 'The settings could not be loaded. Try again in a minute.' });
    }
});

router.put('/', async (req, res) => {
    const { guildId } = req.params, body = req.body && typeof req.body === 'object' ? req.body : {};
    const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId);
    if (!guild) return res.status(503).json({ error: 'The bot for this server is not connected right now. Try again in a minute.' });
    const list = (v, cache) => [...new Set((Array.isArray(v) ? v : []).map(String))].filter((id) => cache?.has(id));
    const on = body.on === true, channels = list(body.channels, guild.channels?.cache), roles = list(body.roles, guild.roles?.cache).filter((id) => id !== guild.id);
    if (on && !channels.length) return res.status(400).json({ error: 'Choose at least one channel.' });
    if (on && !roles.length) return res.status(400).json({ error: 'Choose at least one staff role.' });
    try {
        await saveStaffLinkSettings(guildId, { on, channels, roles });
        logger.info(`[API staff-links] ${on ? 'on' : 'off'} in ${guildId}: ${channels.length} channel(s), ${roles.length} role(s)`);
        res.json({ success: true, on, channels, roles });
    } catch (err) {
        logger.error(`[API staff-links] save failed: ${err.message}`);
        res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
    }
});

export default router;
