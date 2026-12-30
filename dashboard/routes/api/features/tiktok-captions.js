/**
 * TikTok page, "Send some videos to another channel" (core/caption-routes.js).
 * Mounted at /api/guilds/:guildId/tiktok-captions.
 *
 *   GET    /       { routes: [{ id, creatorId, creator, words, channelId }] }
 *   POST   /       { creatorId, words, channelId }   a new rule; words: "ellie, #dogmom"
 *   PATCH  /:id    the same fields                    change it
 *   DELETE /:id
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { isFeedTarget } from '../../../../core/feed-target.js';
import { CaptionRouteError, captionRoutes, removeCaptionRoute, saveCaptionRoute } from '../../../../core/caption-routes.js';

const router = express.Router({ mergeParams: true });

const failed = (res, err, what) => {
    if (err instanceof CaptionRouteError) return res.status(400).json({ error: err.message });
    logger.error(`[API tiktok-captions] ${what} failed: ${err.message}`);
    return res.status(500).json({ error: 'That did not work. Try again in a minute.' });
};

/** The id of a text or announcement channel of this server, or null. Threads are not offered: the video job only knows channels. */
function channelIn(guildId, raw) {
    const channel = global.botManager?.getClientForGuild?.(guildId)?.guilds.cache.get(guildId)?.channels.cache.get(String(raw || ''));
    return channel && isFeedTarget(channel) && !channel.isThread?.() ? String(channel.id) : null;
}

async function save(req, res, id) {
    const { guildId } = req.params, body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
        const channelId = channelIn(guildId, body.channelId);
        if (!channelId) return res.status(400).json({ error: 'Choose a text or announcement channel of this server.' });
        res.json({ success: true, id: await saveCaptionRoute(guildId, { id, creatorId: body.creatorId, words: body.words, channelId }) });
    } catch (err) {
        failed(res, err, 'save');
    }
}

router.get('/', async (req, res) => {
    try {
        res.json({ routes: await captionRoutes(req.params.guildId) });
    } catch (err) {
        failed(res, err, 'list');
    }
});
router.post('/', (req, res) => save(req, res, null));
router.patch('/:id', (req, res) => save(req, res, Number.parseInt(req.params.id, 10) || 0));

router.delete('/:id', async (req, res) => {
    try {
        if (!(await removeCaptionRoute(req.params.guildId, Number.parseInt(req.params.id, 10) || 0))) return res.status(404).json({ error: 'That rule is not there any more. Reload the page.' });
        res.json({ success: true });
    } catch (err) {
        failed(res, err, 'remove');
    }
});

export default router;
