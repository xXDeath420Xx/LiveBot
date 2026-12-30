import { Events } from 'discord.js';

/**
 * Is this MESSAGE_UPDATE a real edit (the author changed it), rather than Discord unfurling a link, pinning or
 * re-signing attachment URLs? Those non-edits were about 90% of message_logs writes (data-handling report,
 * 2026-11-22). A real edit carries an edited timestamp that differs from the one we already had.
 */
export function isRealEdit(oldMessage, newMessage) {
    if (!newMessage?.editedTimestamp) return false;
    if (oldMessage && !oldMessage.partial && oldMessage.editedTimestamp === newMessage.editedTimestamp) return false;
    return true;
}

// Discord sends these events for old messages too (a pin, an unfurled link), with the time of an edit long ago.
const FRESH_EDIT_MS = 5 * 60 * 1000;

/**
 * The text before an edit somebody just made, or null when there is nothing to compare: no edit, an old one sent again,
 * the same text, or a message that is neither in memory nor stored (a member who opted out of message logging). Without
 * it nobody can tell what the edit added from what was judged when the message was posted.
 */
export function textBeforeEdit(oldMessage, newMessage, prior, now = Date.now()) {
    if (!isRealEdit(oldMessage, newMessage) || now - newMessage.editedTimestamp > FRESH_EDIT_MS) return null;
    const before = oldMessage && !oldMessage.partial ? oldMessage.content : prior?.content;
    return typeof before === 'string' && before !== newMessage.content ? before : null;
}
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import logger from '../utils/logger.js';
import { logMessageUpdate } from '../core/log-manager.js';
import { saveMessage, queueMessage, getMessageById } from '../utils/message-cache.js';
import { recordEdit } from '../core/message-revisions.js';
import { isMessageLoggingOptedOut } from '../core/privacy-settings.js';
import { checkMessage as checkWordFilter } from '../core/word-filter.js';
import { checkEditedMessage } from '../core/edited-message-checks.js';
import inviteFilter from './inviteLinkFilter.js';
import rickrollFilter from './rickrollFilter.js';
import { scanMessage as scanSecrets } from '../core/secret-scanner.js';
import { containsSecret } from '../core/secret-scan-logic.js';
import { handleAutoTranslateEdit } from '../core/translate/auto-translate.js';
import { markStage } from '../core/nsfw-protection.js';
import { marksOf } from '../core/nsfw-logic.js';
import { DISBOARD_ID, onDisboardMessage } from '../core/bump-reminder.js';

export default {
  name: Events.MessageUpdate,
  async execute(oldMessage, newMessage) {
    // Auto-translate: keep the translation reply in step with the edit (fire and forget, handles partials itself).
    handleAutoTranslateEdit(oldMessage, newMessage).catch((err) => { try { logger.warn(`[Translate] auto-translate edit failed: ${err?.message}`); } catch { /* never break the event */ } });
    try {
      // Deliberately NOT fetching a partial oldMessage: it is a detached clone, so
      // fetch() patches the cached (already-updated) message and leaves the clone
      // untouched — one API call per event that tells us nothing about the old
      // content. log-manager falls back to our message_logs copy instead.

      if (newMessage.partial) {
        try {
          await newMessage.fetch();
        } catch (error) {
          logger.debug('[MessageUpdate] Failed to fetch partial new message', {
            messageId: newMessage.id
          });
          return;
        }
      }

      if (newMessage.author?.id === DISBOARD_ID) onDisboardMessage(newMessage);   // an answer to /bump that arrives as an edit

      // An edit that adds a bot token, webhook URL or API key (core/secret-scanner.js): the message is removed and
      // nothing below sees it (no edit log with the secret, no AI moderation). The stored copy is redacted either way.
      if (newMessage.guild && !newMessage.author?.bot && containsSecret(newMessage.content)
        && !(newMessage.client.isDefaultBot && await shouldIgnoreGuild(newMessage.guild.id))) {
        if (await scanSecrets(newMessage, { edited: true })) return;
      }

      // The stored copy BEFORE this edit overwrites it: the edit log's "Before" and the first entry of the message's
      // edit history (core/message-revisions.js). Opted-out members have no stored copy and no history.
      const optedOut = newMessage.author?.id ? await isMessageLoggingOptedOut(newMessage.author.id) : false;
      const prior = newMessage.guild && !optedOut ? await getMessageById(newMessage.id) : null;

      await logMessageUpdate(oldMessage, newMessage, { prior });

      // Store the latest version (text, attachments, embeds; any author) so delete logs show it, and so a message
      // this bot never saw being sent is stored from its first edit (opted-out members excluded), then keep the
      // version this edit replaced and the new one in message_revisions.
      // A real edit is written at once (message_revisions needs the row id); every other update (unfurls, pins,
      // refreshed attachment URLs) goes through the write-behind buffer like a new message.
      if (newMessage.guild) {
        if (isRealEdit(oldMessage, newMessage)) {
          saveMessage(newMessage)
            .then((rowId) => (rowId ? recordEdit(oldMessage, newMessage, { prior, rowId }) : null))
            .catch(() => {});
        } else {
          queueMessage(newMessage);
        }
      }

      // Discord can finish looking at a picture after it was posted: the mark comes in an update that is not an edit.
      if (newMessage.guild && marksOf(newMessage) && !(newMessage.client.isDefaultBot && await shouldIgnoreGuild(newMessage.guild.id))
        && await markStage(newMessage)) return;

      // An edit can add a filtered word, an invite or a blocked link to a message that was clean when it was sent.
      if (newMessage.guild && oldMessage.content !== newMessage.content
        && !(newMessage.client.isDefaultBot && await shouldIgnoreGuild(newMessage.guild.id))) {
        if (await checkWordFilter(newMessage)) return;
        const before = textBeforeEdit(oldMessage, newMessage, prior);
        if (before !== null && (await inviteFilter.execute(newMessage, { before }) || await rickrollFilter.execute(newMessage, { before })
          || await checkEditedMessage(newMessage, before))) return;
        // ...or turn a clean message into a scam (core/ai-moderation.js; not awaited).
        import('../core/ai-moderation.js').then(m => m.screenMessage(newMessage, { edited: true })).catch(() => {});
      }
    } catch (error) {
      logger.error('[MessageUpdate] Error logging message update', {
        error: error.message,
        stack: error.stack,
        guildId: newMessage.guild?.id,
        messageId: newMessage.id
      });
    }
  }
};
