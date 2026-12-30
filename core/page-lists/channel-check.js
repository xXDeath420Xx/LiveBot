/* For the lists whose Add is a channel picked by its id. */
import pool from '../../utils/db.js';
import { resolveBotForGuild } from '../../utils/bot-resolver.js';

/** Why the bot cannot post in this channel of the server, or null when it can. */
export async function textChannelProblem(guildId, id) {
    const bot = await resolveBotForGuild(guildId, { db: pool });
    const ch = await bot.rest(`/channels/${id}`).catch(() => null);
    if (!ch || String(ch.guild_id) !== String(guildId)) return 'The bot cannot see that channel.';
    if (ch.type !== 0 && ch.type !== 5) return 'Pick a text or announcement channel.';
    return null;
}
