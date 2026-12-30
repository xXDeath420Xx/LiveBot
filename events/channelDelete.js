import { Events, EmbedBuilder, ChannelType, AuditLogEvent } from 'discord.js';
import logger from '../utils/logger.js';
import { isRoomNoise, sendLogEmbed, saveAuditLog } from '../core/log-manager.js';
import { themeColor } from '../core/guild-theme.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { waitForEntry } from '../utils/audit-log-correlator.js';
import { onChannelDelete as autoRoleCategoryChannelDelete } from '../core/auto-role-categories.js';
import { markTicketChannelGone } from '../core/ticket-manager.js';
import { channelName } from '../core/hidden-channels.js';
import { asks, whoDid, whoFields } from '../core/log-who.js';
import { rememberGone } from '../core/gone-names.js';

export default {
  name: Events.ChannelDelete,
  async execute(channel) {
    try {
      const guild = channel.guild;
      if (!guild) return;
      rememberGone(channel);   // first of all: other logs of this moment name it too

      // Inverse of the auto-role-category create flow: if the parent category is
      // registered and no sibling channel still derives the same role name, drop
      // the role (which cascades through guildRoleDelete to clean the panel).
      autoRoleCategoryChannelDelete(channel).catch(() => {});

      // A ticket channel deleted by hand (or by the staff Delete button): close its ticket row, so the
      // member is not held at their open-ticket limit by a ticket nobody can reach (migration 514).
      if (channel.type !== ChannelType.GuildCategory) markTicketChannelGone(channel.id).catch(() => {});

      // Correlator first; direct audit log fetch is now a fallback.
      let entry = await waitForEntry(guild.id, AuditLogEvent.ChannelDelete, channel.id, 1000);
      if (!entry) {
        const auditLogs = await guild.fetchAuditLogs({
          type: AuditLogEvent.ChannelDelete,
          limit: 1
        }).catch(() => null);
        if (auditLogs && auditLogs.entries.size > 0) {
          const first = auditLogs.entries.first();
          if (first.target?.id === channel.id) entry = first;
        }
      }

      if (entry && channel.client.antiNukeManager) {
        await channel.client.antiNukeManager.trackChannelDelete(guild, channel, entry.executor);
      }
      const by = await whoDid(guild, asks.channelDeleted(channel), { entry, waitMs: 0 });
      if (await isRoomNoise(channel, by)) return;

      // Get channel type name
      const channelTypes = {
        [ChannelType.GuildText]: 'Text Channel',
        [ChannelType.GuildVoice]: 'Voice Channel',
        [ChannelType.GuildCategory]: 'Category',
        [ChannelType.GuildAnnouncement]: 'Announcement Channel',
        [ChannelType.GuildStageVoice]: 'Stage Channel',
        [ChannelType.GuildForum]: 'Forum Channel',
        [ChannelType.GuildDirectory]: 'Directory',
        [ChannelType.GuildMedia]: 'Media Channel'
      };

      const channelTypeName = channelTypes[channel.type] || 'Unknown';

      // Create embed
      const embed = new EmbedBuilder()
        .setColor(themeColor(guild?.id, 'danger')) // Red
        .setTitle('🗑️ Channel Deleted')
        .setDescription(`A ${channelTypeName.toLowerCase()} has been deleted`)
        .addFields(
          { name: 'Channel Name', value: channelName(channel), inline: true },
          { name: 'Type', value: channelTypeName, inline: true },
          { name: 'ID', value: `\`${channel.id}\``, inline: true }
        );

      // Add category if applicable
      if (channel.parent) {
        embed.addFields({ name: 'Category', value: channelName(channel.parent), inline: true });
      }

      embed.addFields(whoFields(by)).setTimestamp();

      // Send log
      await sendLogEmbed(guild, 'channelDelete', embed);

      // Persist to audit_logs like every other logged event (same row shape as
      // log-manager's logChannelDelete, which is not called here because it would post a
      // second embed). Where a custom bot serves the guild, only that bot writes the row.
      if (!(channel.client.isDefaultBot && await shouldIgnoreGuild(guild.id))) {
        await saveAuditLog(
          guild.id,
          'CHANNEL_DELETE',
          null,
          channel.id,
          null,
          channel.id,
          'Channel deleted',
          null,
          channelName(channel),
          null,
          { type: channel.type, typeName: channelTypeName, parentId: channel.parentId || null },
          by
        );
      }

      logger.info('[ChannelDelete] Channel deleted', {
        guildId: guild.id,
        channelId: channel.id,
        channelName: channelName(channel),
        channelType: channelTypeName
      });
    } catch (error) {
      logger.error('[ChannelDelete] Error logging channel deletion', {
        error: error.message,
        stack: error.stack,
        channelId: channel?.id,
        guildId: channel?.guild?.id
      });
    }
  }
};
