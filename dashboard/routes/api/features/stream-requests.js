/**
 * Requests to be announced, on the Streamer sign-up page (partials/manage/_stream-requests.ejs). Mounted at
 * /api/guilds/:guildId/stream-requests, behind apiCheckAuth and apiCheckGuildAdmin. The rules are core/stream-requests.js's.
 *
 *   GET  /              { open, answered, ways, approversUnseen }   what waits, the last answers, whether the other ways are on,
 *                       and whether the server still has to be told that only staff can answer now
 *   POST /:id/answer    { approve, reason? }
 *
 * The settings are the `stream-requests` spec, saved through /feature-config/stream-requests.
 */
import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { answer, approversUnseen, listRequests, whyNotAnswer } from '../../../../core/stream-requests.js';

const router = express.Router({ mergeParams: true });

/** Is the other way in use here? A table that cannot be read counts as "not known". */
const inUse = (sql, guildId) => pool.execute(sql, [guildId]).then(([[r]]) => !!Number(r?.n), () => null);

router.get('/', async (req, res) => {
    const { guildId } = req.params;
    try {
        const [lists, unseen, channel, promo, auto] = await Promise.all([
            listRequests(guildId),
            approversUnseen(guildId),
            inUse('SELECT COUNT(*) AS n FROM stream_signup_config WHERE guild_id = ? AND stream_signup_channel_id IS NOT NULL', guildId),
            inUse('SELECT COUNT(*) AS n FROM self_promo_config WHERE guild_id = ? AND enabled = 1', guildId),
            inUse('SELECT COUNT(*) AS n FROM guild_streamer_auto_track WHERE guild_id = ? AND enabled = 1', guildId),
        ]);
        res.json({ success: true, ...lists, approversUnseen: unseen, ways: { signup: channel, promo, auto } });
    } catch (error) {
        logger.error('[API stream-requests] list failed', { guildId, error: error.message });
        res.status(500).json({ error: 'The requests could not be loaded.' });
    }
});

router.post('/:id/answer', async (req, res) => {
    const { guildId, id } = req.params;
    try {
        if (!req.guildObject) return res.status(503).json({ error: 'The bot is not available right now. Try again in a minute.' });
        const why = await whyNotAnswer(req.guildObject, req.user?.id);
        if (why) return res.status(403).json({ error: why });
        const result = await answer({ guild: req.guildObject, id: Number(id) || 0, approve: req.body?.approve === true, by: req.user.id, reason: req.body?.reason || null });
        res.status(result.ok ? 200 : 409).json(result.ok ? { success: true, message: plain(result.text) } : { error: plain(result.text) });
    } catch (error) {
        logger.error('[API stream-requests] answer failed', { guildId, error: error.message });
        res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
    }
});

/** The sentences are written for Discord: bold marks and mentions mean nothing on a page. */
const plain = (text) => String(text).replace(/ by <@\d+>/g, '').replace(/\*\*/g, '').replace(/\\([_*~`|>])/g, '$1');

export default router;
