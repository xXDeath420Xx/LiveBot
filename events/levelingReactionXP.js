// Reaction XP (level_config.reaction_xp_*, migration 560): reacting to a message, and getting a
// reaction on yours, earns XP where a server switched it on. Its own file so it runs regardless of
// messageReactionAdd.js's early returns; the loader in index.js registers every file in events/.
// The default bot leaves servers that have their own custom bot to that bot, as message XP does.
import { Events } from 'discord.js';
import logger from '../utils/logger.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';

export default {
    name: Events.MessageReactionAdd,
    async execute(reaction, user) {
        try {
            const guildId = reaction?.message?.guildId;
            const lm = reaction?.client?.levelingManager;
            if (!guildId || !lm || user?.bot) return;
            if (reaction.client.isDefaultBot && await shouldIgnoreGuild(guildId)) return;
            await lm.handleReactionXP(reaction, user);
        } catch (error) {
            logger.error('[Leveling] Reaction XP failed', {
                error: error.message,
                messageId: reaction?.message?.id,
                userId: user?.id,
            });
        }
    }
};
