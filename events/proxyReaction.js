// Proxy members (core/proxy): ❌ on a reposted message deletes it (its sender, or a moderator); ❓ DMs the reactor who sent it.
// Its own file so it runs whatever messageReactionAdd.js returns early on; the loader in index.js registers every file in events/.
// Messages that are not reposts cost one check of message.webhookId.
import { Events } from 'discord.js';
import logger from '../utils/logger.js';
import { handleProxyReaction } from '../core/proxy/proxy.js';

export default {
    name: Events.MessageReactionAdd,
    async execute(reaction, user) {
        try {
            await handleProxyReaction(reaction, user);
        } catch (error) {
            logger.error('[Proxy] Reaction handler failed', { error: error.message, messageId: reaction?.message?.id, userId: user?.id });
        }
    }
};
