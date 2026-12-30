/**
 * Live alert style page, "One live channel for several servers" (core/shared-live.js). Mounted at /api/guilds/:guildId/shared-live.
 *
 *   GET    /                { shared: {...} | null, choices: [{ id, name }], elsewhere: [{ id, name }] }
 *                           choices: the servers this person ran when they signed in that have the bot; elsewhere: whose channel shows this
 *                           server's streamers
 *   PUT    /                { channelId, servers: [ids], without: [streamer names] }   whether they run a server they add is asked now
 *   DELETE /                stop it; the cards go within a minute
 *   DELETE /in/:targetId    this server's streamers are not shown there any more
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { isFeedTarget } from '../../../../core/feed-target.js';
import { managesGuild } from '../../../services/staff-read-log.js';
import { askableServer, liveGuildAccess } from '../../../services/guild-access.js';
import { SharedLiveError, leaveSharedLive, saveSharedLive, sharedLiveOf, shownElsewhere, stopSharedLive } from '../../../../core/shared-live.js';

const router = express.Router({ mergeParams: true });

/** For the page; which servers the owner's channel leaves out is nobody else's business. */
const forPage = (shared) => { if (shared) delete shared.exceptServers; return shared; };

const guildOf = (id) => global.botManager?.getClientForGuild?.(id)?.guilds?.cache?.get(id) || null;
/** Did this person run that server when they signed in, and is the bot in it? Good enough for a list, not for a yes. */
const runsIn = (user) => (id) => managesGuild(user, id) && !!guildOf(id);

/** Does this person run that server now? What they signed in with can be a week old, and not knowing is never a yes. */
async function runsNow(user, id) {
    const { guild, status, error } = askableServer(id);
    if (!guild && status === 503) throw new SharedLiveError(error, 503);
    const { ok } = await liveGuildAccess(guild, user?.id);
    if (ok === null) throw new SharedLiveError('Discord did not answer just now, so your rights in the servers you added could not be checked. Try again in a moment.', 503);
    return ok;
}

const failed = (res, err, what) => {
    if (err instanceof SharedLiveError) return res.status(err.status).json({ error: err.message });
    if (err.code === 'ER_BAD_FIELD_ERROR') return res.status(503).json({ error: 'That is not available yet. Try again after the next update.' });
    logger.error(`[API shared-live] ${what} failed: ${err.message}`);
    return res.status(500).json({ error: 'That did not work. Try again in a minute.' });
};

router.get('/', async (req, res) => {
    const { guildId } = req.params, runs = runsIn(req.user);
    try {
        const ids = [...new Set([guildId, ...(req.user?.guilds || []).map((g) => String(g.id)).filter(runs)])];
        const choices = ids.map((id) => ({ id, name: guildOf(id)?.name || 'This server' }));
        res.json({ shared: forPage(await sharedLiveOf(guildId)), choices, elsewhere: await shownElsewhere(guildId) });
    } catch (err) {
        failed(res, err, 'load');
    }
});

router.put('/', async (req, res) => {
    const { guildId } = req.params, body = req.body && typeof req.body === 'object' ? req.body : {};
    const channel = guildOf(guildId)?.channels?.cache?.get(String(body.channelId || ''));
    if (!channel || !isFeedTarget(channel) || channel.isThread?.()) return res.status(400).json({ error: 'Choose a text or announcement channel of this server.' });
    try {
        await saveSharedLive(guildId, {
            channelId: String(channel.id), servers: body.servers, without: Array.isArray(body.without) ? body.without : [],
            runs: (id) => id === guildId || runsNow(req.user, id),   // whoever may open this page may choose this server
        });
        logger.info(`[API shared-live] saved in ${guildId}`);
        res.json({ success: true, shared: forPage(await sharedLiveOf(guildId)) });
    } catch (err) {
        failed(res, err, 'save');
    }
});

router.delete('/', async (req, res) => {
    try {
        if (!(await stopSharedLive(req.params.guildId))) return res.status(404).json({ error: 'There is none to stop.' });
        logger.info(`[API shared-live] stopped in ${req.params.guildId}`);
        res.json({ success: true });
    } catch (err) {
        failed(res, err, 'stop');
    }
});

router.delete('/in/:targetId', async (req, res) => {
    try {
        if (!(await leaveSharedLive(req.params.guildId, req.params.targetId))) return res.status(404).json({ error: 'Your streamers are not shown there any more.' });
        logger.info(`[API shared-live] ${req.params.guildId} left the channel of ${req.params.targetId}`);
        res.json({ success: true });
    } catch (err) {
        failed(res, err, 'leave');
    }
});

export default router;
