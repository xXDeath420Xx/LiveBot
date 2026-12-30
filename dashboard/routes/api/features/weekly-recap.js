/**
 * "Post it now" on the Weekly recap page: `POST /api/guilds/:guildId/weekly-recap/post` (partials/manage/_weekly-recap.ejs) posts the last seven
 * days in the saved channel; the schedule stays as it is. What it looks like and a test: core/post-previews/weekly-recap.js. The settings are
 * on the generic part of the page; core/weekly-recap-manager.js builds and posts it.
 */
import express from 'express';
import pool from '../../../../utils/db.js';
import { withGuild, postingChannel } from '../../../services/guild-route.js';
import { postRecapIfDue } from '../../../../core/weekly-recap-manager.js';

const router = express.Router({ mergeParams: true });

const WHY_NOT = {
    not_configured: 'Switch the recap on, choose a channel and save first.', nothing_to_say: 'There is nothing to report for the last seven days.',
    channel_unreachable: 'The saved channel is gone, or the bot cannot see it.', no_client: 'The bot is not in this server, or is still starting.',
};
router.post('/post', withGuild('Could not post the recap.', async (guild, req, res) => {
    const refuse = (error) => res.status(400).json({ success: false, error });
    const [[config]] = await pool.execute('SELECT channel_id FROM weekly_recap_config WHERE guild_id = ? AND enabled = 1', [guild.id]);
    if (!config) return refuse(WHY_NOT.not_configured);
    if (!guild.channels.cache.has(String(config.channel_id))) return refuse(WHY_NOT.channel_unreachable);
    const { channel, error } = await postingChannel(guild, req.user.id, config.channel_id);
    if (error) return refuse(error);
    const out = await postRecapIfDue(guild.id, { now: true, sentence: false });
    if (!out.posted) return refuse(WHY_NOT[out.reason] ?? 'Discord did not take the post.');
    res.locals.changeSummary = `Posted the weekly recap in #${channel.name}`;
    res.json({ success: true, message: `Posted in #${channel.name}.` });
}));

export default router;
