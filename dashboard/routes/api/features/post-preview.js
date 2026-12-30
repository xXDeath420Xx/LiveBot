/**
 * "Show me" and "Post a test" on every page whose feature posts by itself (core/post-previews, partials/kit/_post-preview.ejs).
 *
 * GET  /api/guilds/:guildId/preview/:feature?id=     { line }: when the next one comes, or what is missing
 * POST /api/guilds/:guildId/preview/:feature         { form, id } -> { line, messages, note, example }: nothing is posted
 * POST /api/guilds/:guildId/preview/:feature/test    { form, id } -> { text, url }: posted in the form's channel, marked as a test
 *
 * `form` is what the page shows now, saved or not; `id` is the row of a list the preview belongs to.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { PreviewError, postLine, showPost, testPost } from '../../../../core/post-previews/index.js';

const router = express.Router({ mergeParams: true });
const lastTest = new Map();   // guild:feature -> when: a double click posts one

const answer = (run, failed) => async (req, res) => {
    const { guildId, feature } = req.params;
    try {
        const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId);
        if (!guild) throw new PreviewError('The bot cannot see this server right now. Try again in a minute.', 503);
        res.set('Cache-Control', 'no-store');
        res.json(await run(guild, feature, { form: req.body?.form, id: req.body?.id ?? req.query.id, user: req.user }));
    } catch (error) {
        if (error instanceof PreviewError) return res.status(error.status).json({ error: error.message });
        logger.error(`[API preview ${feature}] ${error.message}`, { guildId, stack: error.stack });
        res.status(500).json({ error: failed });
    }
};

router.get('/:feature', answer(postLine, 'Could not find out when the next one comes.'));
router.post('/:feature', answer(showPost, 'The preview could not be made. Try again in a minute.'));
router.post('/:feature/test', (req, res, next) => {
    const key = `${req.params.guildId}:${req.params.feature}`;
    const now = Date.now();
    if (now - (lastTest.get(key) ?? 0) < 5000) return res.status(429).json({ error: 'Wait a few seconds before you send another test.' });
    lastTest.set(key, now);
    if (lastTest.size > 2000) lastTest.clear();
    next();
}, answer(testPost, 'The test could not be sent. Try again in a minute.'));

export default router;
