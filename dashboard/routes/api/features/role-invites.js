/**
 * Invite links that give a role: `/api/guilds/:guildId/role-invites` (Utilities page, partials/manage/_role-invites.ejs; core/role-invites.js).
 *
 *   GET    /        every link of the server that gives a role
 *   POST   /        make one: { channel_id, role_ids, max_age, max_uses, label }
 *   DELETE /:code   delete it in Discord; one that has ended goes from the list
 *
 * Gated by apiCheckGuildAdmin upstream; core/role-invites.js asks what this person could do in Discord themselves.
 */
import express from 'express';
import { withGuild } from '../../../services/guild-route.js';
import { createInviteLink, endInviteLink, listInviteLinks } from '../../../../core/role-invites.js';

const router = express.Router({ mergeParams: true });

router.get('/', withGuild('Could not load the links.', async (guild, req, res) => {
    res.json({ success: true, ...await listInviteLinks(guild), paused: guild.features?.includes('INVITES_DISABLED') ?? false });
}));

router.post('/', withGuild('Could not make the link.', async (guild, req, res) => {
    const { link, error } = await createInviteLink(guild, req.user.id, req.body ?? {});
    if (error) return res.status(400).json({ success: false, error });
    res.locals.changeSummary = `Made an invite link for ${link.roles.map((r) => `@${r.name}`).join(', ')}${link.label ? ` (${link.label})` : ''}`;
    res.json({ success: true, link });
}));

router.delete('/:code', withGuild('Could not delete the link.', async (guild, req, res) => {
    const no = await endInviteLink(guild, req.user.id, req.params.code);
    if (no) return res.status(400).json({ success: false, error: no });
    res.locals.changeSummary = `Deleted the invite link ${req.params.code}`;
    res.json({ success: true });
}));

export default router;
