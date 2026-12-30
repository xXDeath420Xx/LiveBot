/**
 * The player panel section of the Music page (core/music-panel.js, the same panel as /music panel create and delete).
 *   GET    /api/guilds/:guildId/music-panel                   { channelId, channel }, both null when there is no panel
 *   POST   /api/guilds/:guildId/music-panel { channelId }     posts it there; the one in another channel goes away
 *   DELETE /api/guilds/:guildId/music-panel
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import { musicOffNote } from '../../../../utils/music_helpers.js';
import { missingPermissions, permissionName } from '../../../../core/bot-permissions.js';
import { getPanel, postPanel, removePanel } from '../../../../core/music-panel.js';

const router = express.Router({ mergeParams: true });
const NEEDS = ['ViewChannel', 'SendMessages', 'EmbedLinks', 'ReadMessageHistory'];
const clientOf = (guildId) => { const c = global.botManager?.getClientForGuild?.(guildId); return c?.guilds?.cache?.has(guildId) ? c : null; };

const handle = (what, fn) => async (req, res) => {
    const { guildId } = req.params;
    const client = clientOf(guildId);
    if (!client) return res.status(503).json({ error: 'The bot is not online in this server right now. Try again in a minute.' });
    try { await fn(req, res, client, client.guilds.cache.get(guildId)); }
    catch (error) {
        logger.error(`[MusicPanel API] ${what} failed`, { guildId, error: error.message });
        res.status(500).json({ error: `Could not ${what}. Try again in a minute.` });
    }
};

router.get('/', handle('load the player panel', async (req, res, client, guild) => {
    const panel = await getPanel(guild.id);
    res.json({ channelId: panel?.channel_id ?? null, channel: guild.channels.cache.get(panel?.channel_id)?.name ?? null });
}));

router.post('/', handle('post the player panel', async (req, res, client, guild) => {
    const channel = guild.channels.cache.get(String(req.body?.channelId || ''));
    if (!channel?.isTextBased?.()) return res.status(400).json({ error: 'Choose a channel first.' });
    const missing = missingPermissions(guild.members.me, channel, NEEDS);
    if (missing.length) return res.status(400).json({ error: `The bot can't post in #${channel.name}. It needs: ${missing.map(permissionName).join(', ')}.` });
    await postPanel(client, channel);
    const off = (await musicOffNote(guild.id)) ? ' Its buttons work once Music is switched on.' : '';
    res.json({ message: `Posted in #${channel.name}.${off}`, channelId: channel.id, channel: channel.name });
}));

router.delete('/', handle('remove the player panel', async (req, res, client, guild) => {
    const removed = await removePanel(client, guild.id);
    res.json({ message: removed ? 'Removed.' : 'There was no player panel.' });
}));

export default router;
