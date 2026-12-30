import { Events, EmbedBuilder } from 'discord.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import logger from '../utils/logger.js';
import { sendLogEmbed, saveAuditLog, resolveLogTarget, notStoredReason, isOwnLogPost, deletionForRow } from '../core/log-manager.js';
import { getMessagesByIds, markMessagesDeleted, withheldAuthor, saveMessage } from '../utils/message-cache.js';
import { attributeDeletion } from '../core/delete-attribution-live.js';
import { describeDeleter } from '../core/delete-attribution.js';
import { whoDeleted } from '../core/log-who.js';
import { renderEmbedSummary, summarizeEmbeds } from '../utils/embed-summary.js';
import { themeColor } from '../core/guild-theme.js';
import { getEvidenceConfig, preserveBulkDeletedAttachments } from '../core/evidence-capture.js';
import { redactSecrets } from '../core/secret-scan-logic.js';
import { handleAutoTranslateDelete } from '../core/translate/auto-translate.js';
import { postsGone } from '../core/post-threads.js';

export default {
  name: Events.MessageBulkDelete,
  async execute(messages, channel) {
    postsGone(channel, [...messages.keys()]);
    // Auto-translate: purged source messages take their translation replies with them (fire and forget, never
    // changes this event's flow).
    try {
      for (const message of messages.values()) {
        handleAutoTranslateDelete(message).catch((err) => { try { logger.warn(`[Translate] auto-translate bulk delete failed: ${err?.message}`); } catch { /* never break the event */ } });
      }
    } catch { /* never break the event */ }
    try {
      if (!channel.guild) return;
      // Same rule as messageCreate / messageDelete: a custom bot logs its own guilds.
      if (channel.client.isDefaultBot && await shouldIgnoreGuild(channel.guild.id)) return;

      const messageCount = messages.size;
      const channelMention = channel.toString();

      // Bulk lookup from DB for any uncached messages
      const messageIds = [...messages.keys()];
      const cachedMessages = await getMessagesByIds(messageIds);

      // Who wrote them (live copy, else the stored one), and whether they are all our own log posts in the
      // delete-log channel (a cleanup of log posts must not become more log posts).
      const authorIds = new Set();
      let allBots = true;
      let anyKnown = false;
      for (const [id, message] of messages) {
        const dbMsg = cachedMessages.get(id);
        const aid = message.author?.id ?? dbMsg?.author_id ?? withheldAuthor(id);
        if (aid) { authorIds.add(aid); anyKnown = true; }
        if (!message.author && !dbMsg) continue;   // nothing known about this one either way
        const bot = message.author ? (message.author.bot || !!message.webhookId) : !!(dbMsg?.is_bot || dbMsg?.webhook_id);
        if (!bot) allBots = false;
      }
      if ((allBots || !anyKnown) && await isOwnLogPost(channel.guild, channel.id, null, { isBot: allBots, authorKnown: anyKnown })) {
        logger.debug(`[MessageBulkDelete] Skipped a bulk delete of our own log posts in ${channel.id}`);
        await markMessagesDeleted(messageIds, 'BULK_DELETE');
        return;
      }

      // Who deleted them: one of our bots (REST hook), the audit log, or a ban.
      let attribution = null;
      try {
        attribution = await attributeDeletion(channel.guild, { messageIds, channelId: channel.id, authorIds: [...authorIds], kind: 'bulk' });
      } catch (error) {
        attribution = { source: 'unknown', why: `attribution failed: ${error.message}` };
      }

      // Create a sample of deleted messages (up to 10)
      const messageSample = [];
      let notStored = 0;
      let firstNotStoredId = null;
      let count = 0;
      for (const [id, message] of messages) {
        const dbMsg = cachedMessages.get(id);
        if (!message.author && !dbMsg) { notStored++; firstNotStoredId ??= id; }
        if (count >= 10) continue;
        const author = message.author ? message.author.tag : (dbMsg ? dbMsg.author_tag : 'Unknown');
        let text;
        if (!message.author && !dbMsg) {
          text = withheldAuthor(id) ? '[withheld: author opted out]' : '[not stored]';
        } else {
          const rawContent = redactSecrets(message.author ? message.content : dbMsg.content);   // never a pasted secret
          const embed = message.author ? renderEmbedSummary(summarizeEmbeds(message), 100) : renderEmbedSummary(dbMsg.embeds_json, 100);
          text = rawContent ? rawContent.substring(0, 100) : (embed ? `[embed] ${embed.replace(/\n/g, ' ')}` : '[No content]');
        }
        messageSample.push(`**${author}**: ${text}`);
        count++;
      }

      // Attachments of the purged messages. Bots' own messages are skipped; opted-out members
      // are skipped inside preserveBulkDeletedAttachments.
      const withAttachments = [];
      for (const [id, message] of messages) {
        if (message.author?.bot) continue;
        const dbMsg = cachedMessages.get(id);
        if (!message.attachments?.size && !dbMsg?.attachment_urls) continue;
        withAttachments.push({
          messageId: id,
          authorId: message.author?.id ?? dbMsg?.author_id ?? null,
          liveAttachments: message.attachments?.size ? message.attachments : null,
          logRow: dbMsg ?? null,
        });
      }

      let evidence = null;
      if (withAttachments.length && (await getEvidenceConfig(channel.guild.id)).enabled) {
        const target = await resolveLogTarget(channel.guild.id, 'messageDelete').catch((error) => {
          logger.error('[MessageBulkDelete] Could not resolve the delete-log channel', { guildId: channel.guild.id, error: error.message });
          return null;
        });
        evidence = await preserveBulkDeletedAttachments({
          guild: channel.guild,
          sourceChannelId: channel.id,
          entries: withAttachments,
          fallbackChannelId: target?.channelId || null,
        }).catch((error) => {
          logger.error('[MessageBulkDelete] Evidence capture failed', { guildId: channel.guild.id, error: error.message });
          return null;
        });
      }

      const embed = new EmbedBuilder()
        // `message` here used to be the for-of loop variable above, which is out of scope
        // by this point — every bulk delete threw "message is not defined" before the
        // embed was ever sent, so bulk-delete logging never worked. The guild is the
        // channel's guild; that's already been null-checked at the top.
        .setColor(themeColor(channel.guild.id, 'danger')) // Red
        .setTitle('🗑️ Bulk Message Delete')
        .setDescription(`${messageCount} messages were bulk deleted in ${channelMention}`)
        .addFields(
          { name: 'Channel', value: `${channel.name}`, inline: true },
          { name: 'Message Count', value: `${messageCount}`, inline: true },
          { name: 'Channel ID', value: `\`${channel.id}\``, inline: true },
          { name: 'Deleted', value: `<t:${Math.floor(Date.now() / 1000)}:f>`, inline: true },
          { name: 'Deleted by', value: describeDeleter(attribution).slice(0, 1024), inline: false }
        );

      // Add sample messages if available
      if (messageSample.length > 0) {
        embed.addFields({
          name: `Sample Messages (${messageSample.length} of ${messageCount})`,
          value: messageSample.join('\n').substring(0, 1024),
          inline: false
        });
      }

      if (notStored > 0) {
        const why = await notStoredReason(channel.guild, channel, firstNotStoredId).catch(() => null);
        embed.addFields({ name: 'Not stored', value: `${notStored} of ${messageCount} had no stored copy.${why ? ` First: ${why}` : ''}`.substring(0, 1024), inline: false });
      }

      if (withAttachments.length > 0) {
        let value;
        if (evidence && evidence.jumpUrl) {
          value = `${evidence.rehosted} image(s) from ${evidence.messages} message(s) preserved: [view evidence](${evidence.jumpUrl})`;
          if (evidence.failed) value += `\n${evidence.failed} file(s) not preserved (not images, too large or no longer available).`;
          if (evidence.truncated) value += '\nOnly the first 30 files were preserved.';
        } else if (evidence) {
          value = `${withAttachments.length} message(s) had attachments; none could be preserved.`;
        } else {
          value = `${withAttachments.length} message(s) had attachments. Turn on **Deleted-image evidence** on the dashboard to keep copies.`;
        }
        if (evidence?.skippedOptOut) value += `\n${evidence.skippedOptOut} message(s) skipped: author opted out of message logging.`;
        embed.addFields({ name: 'Attachments', value: value.substring(0, 1024), inline: false });
      }

      embed.setTimestamp();

      await sendLogEmbed(channel.guild, 'messageDelete', embed, 'messageDelete', { channel, bot: allBots && anyKnown });

      await saveAuditLog(
        channel.guild.id,
        'MESSAGE_BULK_DELETE',
        null,
        channel.id,
        null,
        channel.id,
        `${messageCount} messages bulk deleted`,
        null,
        null,
        JSON.stringify({ messageCount, channelId: channel.id, deletedBy: attribution?.byId || null, deleteSource: attribution?.source || 'unknown', deleteFeature: attribution?.label || null }),
        {},
        whoDeleted(attribution)
      );

      // Cached copies of purged messages become evidence rather than plain cache. Messages only discord.js held are
      // stored first, so each deleted message has its record.
      for (const [id, message] of messages) {
        if (message.author && !cachedMessages.has(id)) await saveMessage(message);
      }
      await markMessagesDeleted(messageIds, 'BULK_DELETE', deletionForRow(attribution));

      logger.info('[MessageBulkDelete] Bulk message deletion logged', {
        guildId: channel.guild.id,
        channelId: channel.id,
        messageCount,
        deletedBy: describeDeleter(attribution).replace(/\n/g, ' '),
        preservedImages: evidence?.rehosted ?? 0
      });
    } catch (error) {
      logger.error('[MessageBulkDelete] Error logging bulk message deletion', {
        error: error.message,
        stack: error.stack,
        channelId: channel?.id,
        guildId: channel?.guild?.id
      });
    }
  }
};
