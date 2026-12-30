import { Events } from 'discord.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import logger from '../utils/logger.js';
import { logMessageDelete } from '../core/log-manager.js';
import { handleAutoTranslateDelete } from '../core/translate/auto-translate.js';
import { wasProxyDeleted } from '../core/proxy/proxy.js';
import { wasErased } from '../core/member-purge.js';
import { onMessageDeleted as sayWhoPinged } from '../core/deleted-pings.js';
import { postsGone } from '../core/post-threads.js';

export default {
  name: Events.MessageDelete,
  async execute(message) {
    const deletedAt = Date.now();   // finding out who deleted it takes a few seconds
    postsGone(message.channel, [message.id]);   // "a thread under each post": none for a post that is gone
    // An original that proxy members reposted under a member's name (core/proxy): nothing was lost, so no delete log.
    if (wasProxyDeleted(message.id)) return;
    // Auto-translate: a deleted source takes its translation reply with it (fire and forget).
    handleAutoTranslateDelete(message).catch((err) => { try { logger.warn(`[Translate] auto-translate delete failed: ${err?.message}`); } catch { /* never break the event */ } });
    try {
      // A guild served by its own custom bot is logged by that bot — the same rule messageCreate
      // applies. Without it both bots posted the delete log (and, with deleted-image evidence on,
      // both re-uploaded the attachments).
      if (message.guild && message.client.isDefaultBot && await shouldIgnoreGuild(message.guild.id)) return;

      // Erasing a former member (core/member-purge.js): a delete log would put their name and text back into a channel. A copy on the
      // starboard goes with the message.
      if (wasErased(message.id)) {
        await message.client.starboardManager?.handleMessageDelete(message);
        return;
      }

      // The delete log can wait a couple of seconds for the audit log (who deleted it), so it runs alongside the rest.
      const logged = logMessageDelete(message).catch((error) => {
        logger.error('[MessageDelete] Error logging message deletion', { error: error.message, stack: error.stack, guildId: message.guild?.id, messageId: message.id });
      });

      // AI moderation learning loop: a moderator deleting a screened message (core/ai-moderation.js; not awaited).
      import('../core/ai-moderation.js').then(m => m.onMessageDeleted(message)).catch(() => {});

      // Handle starboard message deletion
      if (message.client.starboardManager) {
        await message.client.starboardManager.handleMessageDelete(message);
      }
      const deletion = await logged;
      // It pinged people, who find nothing now: say who it was, where the server wants that.
      if (deletion) await sayWhoPinged(message, { ...deletion, deletedAt });
    } catch (error) {
      logger.error('[MessageDelete] Error logging message deletion', {
        error: error.message,
        stack: error.stack,
        guildId: message.guild?.id,
        messageId: message.id
      });
    }
  }
};
