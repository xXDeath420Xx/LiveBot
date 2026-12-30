/*
 * For API routes that do something in Discord for the person on the page.
 *
 *   router.post('/', withGuild('Could not start the goal.', async (guild, req, res) => { ... }))
 *   const { channel, error } = await postingChannel(guild, req.user.id, req.body.channel_id)
 */
import { PermissionFlagsBits as P } from 'discord.js';
import logger from '../../utils/logger.js';
import { actorIn, mayWriteIn } from '../../core/staff-rights.js';
import { CANNOT_SEE, channelTag, isHiddenChannel } from '../../core/hidden-channels.js';

/** handler(guild, req, res) with the server as the bot that serves it sees it; `failed`: what the page says when Discord or the database did not answer. */
export const withGuild = (failed, handler) => async (req, res) => {
    const { guildId } = req.params;
    const guild = global.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId);
    if (!guild) return res.status(404).json({ success: false, error: 'The bot is not in this server, or is still starting.' });
    try {
        res.set('Cache-Control', 'no-store');
        await handler(guild, req, res);
    } catch (error) {
        logger.error(`[API] ${failed} ${error.message}`, { guildId, stack: error.stack });
        if (!res.headersSent) res.status(500).json({ success: false, error: `${failed} Try again in a moment.` });
    }
};

/** The channel to post in for somebody: one they can write in themselves, and the bot can post embeds in. { channel } or { error }. */
export async function postingChannel(guild, userId, channelId) {
    const channel = guild.channels.cache.get(String(channelId ?? ''));
    if (!channel?.isTextBased?.()) return { error: 'Choose a channel.' };
    if (isHiddenChannel(channel)) return { error: CANNOT_SEE };
    if (!await mayWriteIn(await actorIn(guild, userId), channel)) return { error: `You cannot write in ${channelTag(channel)} yourself, so the bot does not post there for you.` };
    const send = channel.isThread?.() ? P.SendMessagesInThreads : P.SendMessages;
    if (!channel.permissionsFor(guild.members.me)?.has([P.ViewChannel, send, P.EmbedLinks])) return { error: `The bot needs View Channel, Send Messages and Embed Links in ${channelTag(channel)}.` };
    return { channel };
}

export default { withGuild, postingChannel };
