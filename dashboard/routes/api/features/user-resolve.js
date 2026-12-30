/**
 * User resolve API — `GET /api/guilds/:guildId/users/resolve?ids=1,2,3`
 *
 * Names for ids a dashboard page only has as ids (dashboard/public/js/cf-user.js batches every
 * id on a page into one call per ~100). Answers
 *   { users: { [id]: { id, username, displayName, avatar, inServer, left? } },
 *     pending?: [id], retryAfterMs? }
 * built by core/user-display.js, the same shape the feature APIs put in their own `user` fields. Who is asked in which
 * order, and how long: core/user-resolve.js. Lookups that have not finished come back in `pending` and the page asks again
 * after `retryAfterMs`; the page never waits for Discord to show the id.
 * `left: true` marks a named user the member fetch confirmed is not in the server (the page shows
 * a "left" marker); it is omitted when that fetch did not complete.
 *
 * Gated by `apiCheckGuildAdmin` at the parent router, like every guild route.
 */

import express from 'express';
import { parseIdList, MAX_RESOLVE } from '../../../../core/user-display.js';
import { resolvePeople } from '../../../../core/user-resolve.js';

const router = express.Router({ mergeParams: true });

router.get('/resolve', async (req, res) => {
    const { ids, tooMany } = parseIdList(req.query.ids);
    if (tooMany) return res.status(400).json({ error: `At most ${MAX_RESOLVE} ids per request.` });
    if (!ids.length) return res.json({ users: {} });
    const guild = req.guildObject;
    if (!guild) return res.status(503).json({ error: 'The bot is not connected to this server right now.' });

    const { users, pending, retryAfterMs } = await resolvePeople(guild, req.botClient || req.app?.locals?.client, ids);

    // A pending answer must not be cached by the browser: the next poll has to reach us.
    res.set('Cache-Control', pending.length ? 'no-store' : 'private, max-age=60');
    res.json(pending.length ? { users, pending, retryAfterMs } : { users });
});

export default router;
