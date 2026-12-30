/**
 * Trial access for guests — `/api/guilds/:guildId/guest-trials` (Channel access page, _guest-trials.ejs).
 *
 *   GET                       the settings, the links, who is on a trial, how trials ended, and roles that get in the way
 *   PUT                       { enabled, guestRoleId, accessRoleIds, hours, tellThem, keepRole, logChannelId }; what is left out stays
 *   POST   /links             { channelId, uses, hours }
 *   DELETE /links/:code
 *   POST   /guests/:id/keep   end their trial; they stay
 *
 * The same functions as /systems temp-access (core/guest-trials.js).
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { LIMITS, OPEN_LINKS, createGuestLink, rolesInTheWay, saveTrialSettings, stopGuestLink, trialOverview } from '../../../../core/guest-trials.js';
import { pardon } from '../../../../core/temp-access-manager.js';
import { actorIn } from '../../../../core/staff-rights.js';
import { MAX_RESOLVE } from '../../../../core/user-display.js';
import { nameOf, resolvePeople } from '../../../../core/user-resolve.js';
import { requireLiveAccess } from '../../../services/live-access.js';

const router = express.Router({ mergeParams: true });
const SNOWFLAKE = /^\d{17,20}$/;
/** One route, with the same answer for a failure nobody foresaw. */
const route = (run) => async (req, res) => {
    try { await run(req, res, req.guildObject); } catch (error) {
        logger.error(`[API guest-trials] ${req.method} ${req.path} in ${req.guildObject?.id}: ${error.message}`, { stack: error.stack });
        if (!res.headersSent) res.status(503).json({ error: 'Discord or the database did not answer just now. Try again in a moment.' });
    }
};
const answer = (res, out, said, summary) => {
    if (!out.ok) return res.status(400).json({ error: out.text });
    if (summary) res.locals.changeSummary = summary;
    return res.json(said);
};

router.get('/', route(async (req, res, guild) => {
    const { settings, links, guests, counts } = await trialOverview(guild);
    const { users } = await resolvePeople(guild, guild.client, guests.map((g) => g.user_id).slice(0, MAX_RESOLVE));
    res.json({
        settings, counts, limits: LIMITS, inTheWay: settings ? await rolesInTheWay(guild, settings) : [],
        links: links.map((l) => ({ code: l.invite_code, channel: guild.channels.cache.get(l.channel_id)?.name ?? null, used: Number(l.uses_seen) || 0, uses: Number(l.max_uses) || 0, hours: Math.round((Number(l.max_age) || 0) / 3600), at: l.created_at })),
        guests: guests.map((g) => ({ user: users[g.user_id] ?? { id: g.user_id }, until: g.expires_at, code: g.source === 'invite' ? g.invite_code : null })),
    });
}));

router.put('/', requireLiveAccess, route(async (req, res, guild) => {
    const b = req.body ?? {};
    const id = (v) => (v === undefined ? undefined : SNOWFLAKE.test(String(v)) ? String(v) : null);
    const out = await saveTrialSettings(guild, await actorIn(guild, req.user.id), {
        enabled: b.enabled === undefined ? undefined : !!b.enabled, guestRoleId: id(b.guestRoleId), hours: b.hours, logChannelId: id(b.logChannelId),
        accessRoleIds: Array.isArray(b.accessRoleIds) ? b.accessRoleIds.map(String).filter((r) => SNOWFLAKE.test(r)) : undefined,
        tellThem: b.tellThem === undefined ? undefined : !!b.tellThem, keepRole: b.keepRole === undefined ? undefined : !!b.keepRole,
    });
    answer(res, out, { message: out.openLinks ? `Saved. ${OPEN_LINKS}` : out.oldLinks ? 'Saved. Links made before still give the old roles and start no trial: stop them and make new ones.' : 'Saved' }, out.ok && `Trial access for guests: ${out.settings.enabled ? 'on' : 'off'}, ${out.settings.hours} hours`);
}));

router.post('/links', requireLiveAccess, route(async (req, res, guild) => {
    const out = await createGuestLink(guild, req.user, req.body ?? {});
    answer(res, out, { message: `The link is ${out.url}`, code: out.code }, `Made the guest link ${out.code}`);
}));
router.delete('/links/:code', requireLiveAccess, route(async (req, res, guild) => {
    const { code } = req.params;
    const out = await stopGuestLink(guild, code);
    answer(res, out, { message: out.removed ? `The link ${code} is gone from Discord. Guests who are on a trial stay on it.` : `${code} starts no trials any more.` }, `Stopped the guest link ${code}`);
}));

router.post('/guests/:userId/keep', requireLiveAccess, route(async (req, res, guild) => {
    const { userId } = req.params;
    if (!SNOWFLAKE.test(userId)) return res.status(400).json({ error: 'That is not a user ID.' });
    if (!await pardon(guild.id, userId, `kept by ${req.user.username} on the dashboard`)) return res.status(404).json({ error: 'Their trial is over already. Load the page again.' });
    const name = nameOf((await resolvePeople(guild, guild.client, [userId])).users[userId]) ?? userId;
    res.locals.changeSummary = `Ended the trial of ${name}: they stay`;
    return res.json({ message: `${name} stays, with the roles they have.` });
}));

export default router;
