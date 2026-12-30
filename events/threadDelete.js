import { Events } from 'discord.js';
import logger from '../utils/logger.js';
import { logThreadDelete } from '../core/log-manager.js';
import { rememberGone } from '../core/gone-names.js';

export default {
  name: Events.ThreadDelete,
  async execute(thread) {
    try {
      rememberGone(thread);   // first of all: other logs of this moment name it too
      await logThreadDelete(thread);
    } catch (error) {
      logger.error('[ThreadDelete] Error logging thread deletion', {
        error: error.message,
        stack: error.stack,
        guildId: thread.guild?.id,
        threadId: thread.id
      });
    }
  }
};
