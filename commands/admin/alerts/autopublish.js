import { EmbedBuilder, ChannelType, PermissionsBitField } from 'discord.js';
import logger from '../../../utils/logger.js';
import {
  enableAutoPublisher, disableAutoPublisher, getAutoPublisherConfig, setAutoPublisherChannels
} from '../../../core/auto-publisher.js';
import { addChannelId, removeChannelId, describeScope, MAX_AUTO_PUBLISH_CHANNELS } from '../../../core/auto-publisher-rules.js';

// /alerts autopublish add-channel, remove-channel, channels and all-channels choose which announcement channels
// are published (auto_publisher_config.channel_ids, migration 516). No list saved = every announcement channel,
// as before. Going back to every channel is only ever all-channels: remove-channel never removes the last one.
// remove-channel also takes channel-id (autocomplete over the saved list) for a chosen channel that was deleted.
// The dashboard's Utilities page sets the same list.

const DEFAULT_DEPS = { getConfig: getAutoPublisherConfig, setChannels: setAutoPublisherChannels, enable: enableAutoPublisher, disable: disableAutoPublisher };

const OFF_HINT = 'Auto-publish is off: turn it on with `/alerts autopublish enable`.';

/** "#name" lines for the chosen channels, marking ones that were deleted or are no longer announcement channels. */
function channelLines(guild, ids) {
  if (!ids.length) return ['• none: the saved channel list could not be read, so nothing is published. Use `/alerts autopublish add-channel` or `all-channels` to set it again.'];
  return ids.map(id => {
    const ch = guild.channels.cache.get(id);
    if (!ch) return `• deleted channel (${id})`;
    if (ch.type !== ChannelType.GuildAnnouncement) return `• <#${id}> (no longer an announcement channel, so nothing there is published)`;
    return `• <#${id}>`;
  });
}

/** A warning when the bot cannot publish other people's posts in the channel. */
function permissionWarning(channel, me) {
  const perms = me ? channel.permissionsFor(me) : null;
  if (!perms) return '';
  const missing = [];
  if (!perms.has(PermissionsBitField.Flags.ViewChannel)) missing.push('View Channel');
  if (!perms.has(PermissionsBitField.Flags.ManageMessages)) missing.push('Manage Messages');
  return missing.length ? `\nThe bot needs **${missing.join('** and **')}** in <#${channel.id}> to publish other people's posts there.` : '';
}

async function addChannel(interaction, deps) {
  const guild = interaction.guild;
  const channel = interaction.options.getChannel('channel', true);
  if (channel.type !== ChannelType.GuildAnnouncement || !guild.channels.cache.has(channel.id)) {
    return interaction.reply({ content: 'Pick an announcement channel in this server.', ephemeral: true });
  }
  const config = await deps.getConfig(guild.id);
  if (!config) {
    return interaction.reply({ content: 'Could not read the auto-publish settings. Try again in a moment.', ephemeral: true });
  }
  const { ids, changed, full } = addChannelId(config.channel_ids, channel.id);
  if (full) return interaction.reply({ content: `You can choose up to ${MAX_AUTO_PUBLISH_CHANNELS} channels.`, ephemeral: true });
  if (!changed) return interaction.reply({ content: `<#${channel.id}> is already chosen. Auto-publish covers ${describeScope(ids)}.`, ephemeral: true });
  if (!(await deps.setChannels(guild.id, ids))) {
    return interaction.reply({ content: 'Failed to save the channel.', ephemeral: true });
  }
  logger.info('[Alerts AutoPublish] Added channel', { guildId: guild.id, channelId: channel.id, userId: interaction.user.id });
  const first = ids.length === 1 ? '\nMessages in your other announcement channels are no longer published.' : '';
  return interaction.reply({
    content: `Auto-publish now covers ${describeScope(ids)}.${first}${config.is_enabled ? '' : '\n' + OFF_HINT}${permissionWarning(channel, guild.members.me)}`,
    ephemeral: true
  });
}

async function removeChannel(interaction, deps) {
  const guild = interaction.guild;
  const channel = interaction.options.getChannel('channel', false);
  const typed = (interaction.options.getString('channel-id', false) || '').trim().replace(/^<#(\d+)>$/, '$1');
  if (!channel && !typed) {
    return interaction.reply({ content: 'Pick the channel, or for a deleted channel give its id in `channel-id`.', ephemeral: true });
  }
  const id = channel ? channel.id : typed;
  const label = guild.channels.cache.has(id) ? `<#${id}>` : `deleted channel ${id}`;
  const config = await deps.getConfig(guild.id);
  if (!config) {
    return interaction.reply({ content: 'Could not read the auto-publish settings. Try again in a moment.', ephemeral: true });
  }
  if (!config.channel_ids) {
    return interaction.reply({ content: 'No channels are chosen, so every announcement channel is published. Use `/alerts autopublish add-channel` to choose some.', ephemeral: true });
  }
  const { ids, changed, last } = removeChannelId(config.channel_ids, id);
  if (last) {
    return interaction.reply({
      content: `${label} is the only chosen channel, so it was not removed. To publish every announcement channel use \`/alerts autopublish all-channels\`; to stop publishing use \`/alerts autopublish disable\`.`,
      ephemeral: true
    });
  }
  if (!changed) return interaction.reply({ content: `${label} is not one of the chosen channels. Auto-publish covers ${describeScope(ids)}.`, ephemeral: true });
  if (!(await deps.setChannels(guild.id, ids))) {
    return interaction.reply({ content: 'Failed to remove the channel.', ephemeral: true });
  }
  logger.info('[Alerts AutoPublish] Removed channel', { guildId: guild.id, channelId: id, userId: interaction.user.id });
  return interaction.reply({ content: `${label} is no longer published. Auto-publish covers ${describeScope(ids)}.`, ephemeral: true });
}

/** remove-channel channel-id: the saved channels, deleted ones included, filtered by what is typed. */
export async function autocomplete(interaction, deps = DEFAULT_DEPS) {
  const focused = String(interaction.options.getFocused?.() ?? '').toLowerCase();
  const config = await deps.getConfig(interaction.guild.id);
  const choices = (config?.channel_ids || []).map(id => {
    const ch = interaction.guild.channels.cache.get(id);
    return { name: (ch ? `#${ch.name}` : `deleted channel ${id}`).slice(0, 100), value: id };
  }).filter(c => !focused || c.name.toLowerCase().includes(focused) || c.value.includes(focused));
  return interaction.respond(choices.slice(0, 25));
}

export async function execute(interaction, deps = DEFAULT_DEPS) {
  deps = { ...DEFAULT_DEPS, ...deps };
  const subcommand = interaction.options.getSubcommand();
  const guildId = interaction.guild.id;

  switch (subcommand) {
    case 'enable':
      try {
        const success = await deps.enable(guildId);
        if (success) {
          const config = await deps.getConfig(guildId);
          await interaction.reply({
            content: config
              ? `Auto-publisher has been enabled. Messages in ${describeScope(config.channel_ids)} will now be automatically published.`
              : 'Auto-publisher has been enabled, but which channels it covers could not be read just now. Check with `/alerts autopublish status`.',
            ephemeral: true
          });

          logger.info('[Alerts AutoPublish] Enabled auto-publisher', {
            guildId,
            userId: interaction.user.id
          });
        } else {
          await interaction.reply({
            content: 'Failed to enable auto-publisher.',
            ephemeral: true
          });
        }
      } catch (error) {
        logger.error('[Alerts AutoPublish] Failed to enable auto-publisher', {
          error: error.message,
          guildId
        });
        await interaction.reply({
          content: `Failed to enable auto-publisher: ${error.message}`,
          ephemeral: true
        });
      }
      break;

    case 'disable':
      try {
        const success = await deps.disable(guildId);
        if (success) {
          await interaction.reply({
            content: 'Auto-publisher has been disabled.',
            ephemeral: true
          });

          logger.info('[Alerts AutoPublish] Disabled auto-publisher', {
            guildId,
            userId: interaction.user.id
          });
        } else {
          await interaction.reply({
            content: 'Failed to disable auto-publisher.',
            ephemeral: true
          });
        }
      } catch (error) {
        logger.error('[Alerts AutoPublish] Failed to disable auto-publisher', {
          error: error.message,
          guildId
        });
        await interaction.reply({
          content: `Failed to disable auto-publisher: ${error.message}`,
          ephemeral: true
        });
      }
      break;

    case 'status':
      try {
        const config = await deps.getConfig(guildId, { throwOnError: true });
        const isEnabled = config.is_enabled;
        const statusEmbed = new EmbedBuilder()
          .setTitle('Auto-Publisher Status')
          .setColor(isEnabled ? 0x00FF00 : 0xFF0000)
          .setDescription(isEnabled
            ? `Auto-publisher is **enabled**. Messages in ${describeScope(config.channel_ids)} will be automatically published.`
            : 'Auto-publisher is **disabled**. Messages in announcement channels will not be automatically published.')
          .addFields({
            name: 'Channels',
            value: (config.channel_ids ? channelLines(interaction.guild, config.channel_ids).join('\n') : 'Every announcement channel').slice(0, 1024)
          })
          .setTimestamp();

        await interaction.reply({ embeds: [statusEmbed], ephemeral: true });
      } catch (error) {
        logger.error('[Alerts AutoPublish] Failed to check auto-publisher status', {
          error: error.message,
          guildId
        });
        await interaction.reply({
          content: `Failed to check auto-publisher status: ${error.message}`,
          ephemeral: true
        });
      }
      break;

    case 'add-channel':
      return addChannel(interaction, deps);

    case 'remove-channel':
      return removeChannel(interaction, deps);

    case 'channels': {
      const config = await deps.getConfig(guildId);
      if (!config) return interaction.reply({ content: 'Could not read the auto-publish settings. Try again in a moment.', ephemeral: true });
      const body = config.channel_ids
        ? `Auto-publish covers only these channels:\n${channelLines(interaction.guild, config.channel_ids).join('\n')}`
        : 'No channels are chosen, so every announcement channel is published. Use `/alerts autopublish add-channel` to publish only some.';
      return interaction.reply({ content: `${body}${config.is_enabled ? '' : '\n' + OFF_HINT}`.slice(0, 2000), ephemeral: true });
    }

    case 'all-channels': {
      const config = await deps.getConfig(guildId);
      if (!config) return interaction.reply({ content: 'Could not read the auto-publish settings. Try again in a moment.', ephemeral: true });
      if (!config.channel_ids) return interaction.reply({ content: 'Every announcement channel is already published.', ephemeral: true });
      if (!(await deps.setChannels(guildId, null))) {
        return interaction.reply({ content: 'Failed to save the change.', ephemeral: true });
      }
      logger.info('[Alerts AutoPublish] Cleared chosen channels', { guildId, userId: interaction.user.id });
      return interaction.reply({
        content: `Auto-publish covers every announcement channel again.${config.is_enabled ? '' : '\n' + OFF_HINT}`,
        ephemeral: true
      });
    }
  }
}
