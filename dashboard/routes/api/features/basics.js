/**
 * "Turn on the basics" — `/api/guilds/:guildId/basics` (core/basics.js), the button on the overview and on Protection settings
 * (partials/manage/_basics.ejs).
 *
 *   GET   which of the four are off, what each would do, what is in the way, and where alerts would go
 *   POST  { channel_id } or { create_channel: true } when the server has no log channel yet: switch on what is off
 *
 * Gated by `apiCheckGuildAdmin` at the parent router, like the pages of the four. Switching on asks again, live, as the raid
 * lockdown page does: owner, Administrator, Manage Server or a bot-manager role. Undo is Revert on the change it records
 * (features/changes.js).
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { basicsPlan, turnOnBasics } from '../../../../core/basics.js';
import { liveConfigAccess } from '../../../../core/protection-exempt.js';

const router = express.Router({ mergeParams: true });

router.get('/', async (req, res) => {
    try {
        res.json({ success: true, ...await basicsPlan(req.guildObject) });
    } catch (error) {
        logger.error(`[API Basics] plan for ${req.params.guildId}: ${error.message}`);
        res.status(500).json({ success: false, error: 'The settings of this server could not be read. Try again in a moment.' });
    }
});

router.post('/', async (req, res) => {
    const guild = req.guildObject;
    res.locals.changeLogged = true;   // turnOnBasics records the change itself, with what it needs to undo it
    try {
        if (!req.isSuperAdmin && !(await liveConfigAccess(guild, req.user.id)).ok) {
            return res.status(403).json({ success: false, error: 'You need Manage Server, Administrator or a bot-manager role in this server.' });
        }
        const out = await turnOnBasics(guild, {
            by: req.user, where: 'Dashboard', createChannel: req.body?.create_channel === true, channelId: req.body?.channel_id ? String(req.body.channel_id) : null,
        });
        if (!out.ok) return res.status(400).json({ success: false, error: out.error });
        res.json({ success: true, ...out });
    } catch (error) {
        logger.error(`[API Basics] turn on in ${guild?.id}: ${error.message}`, { stack: error.stack });
        res.status(500).json({ success: false, error: 'That did not work. Reload the page to see what is on, then try again.' });
    }
});

export default router;
