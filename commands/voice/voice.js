import { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { handleVoiceTools, addVoiceToolGroups, voiceToolsAutocomplete } from './voice-tools-handler.js';
import { statesIn } from '../../core/voice-people.js';
import { isLocked, loadRoom, MAX_TOPIC, roomAction } from '../../core/voice-room-actions.js';

const hidden = (content) => ({ content, flags: 64, allowedMentions: { parse: [] } });

export default {
  data: addVoiceToolGroups(new SlashCommandBuilder()
    .setName('voice')
    .setDescription('Voice rooms, the chat reader, and live transcription.')
    .setDMPermission(false)
    .addSubcommand(s => s
      .setName('rename').setDescription('Rename your room.')
      .addStringOption(o => o.setName('name').setDescription('New name (max 100 chars).').setRequired(true).setMaxLength(100)))
    .addSubcommand(s => s
      .setName('limit').setDescription('Set the user limit on your room.')
      .addIntegerOption(o => o.setName('count').setDescription('0 for unlimited, otherwise 1-99.').setRequired(true).setMinValue(0).setMaxValue(99)))
    .addSubcommand(s => s.setName('lock').setDescription('Lock the room — @everyone can\'t connect.'))
    .addSubcommand(s => s.setName('unlock').setDescription('Unlock the room.'))
    .addSubcommand(s => s
      .setName('transfer').setDescription('Hand ownership to someone in the room.')
      .addUserOption(o => o.setName('user').setDescription('New owner.').setRequired(true)))
    .addSubcommand(s => s.setName('claim').setDescription('Claim the room if the original owner has left.'))
    .addSubcommand(s => s
      .setName('kick').setDescription('Disconnect someone from your room.')
      .addUserOption(o => o.setName('user').setDescription('Who to kick.').setRequired(true)))
    .addSubcommand(s => s
      .setName('trust').setDescription('Let someone bypass the lock.')
      .addUserOption(o => o.setName('user').setDescription('Who to trust.').setRequired(true)))
    .addSubcommand(s => s
      .setName('untrust').setDescription('Revoke trust.')
      .addUserOption(o => o.setName('user').setDescription('Who to untrust.').setRequired(true)))
    .addSubcommand(s => s
      .setName('topic').setDescription('Set the line under your room in the channel list.')
      .addStringOption(o => o.setName('text').setDescription('The topic. Leave it out to clear it.').setMaxLength(MAX_TOPIC)))
    .addSubcommand(s => s.setName('info').setDescription('Show this room\'s state.'))),

  async autocomplete(interaction) {
    return voiceToolsAutocomplete(interaction);
  },

  async execute(interaction) {
    // reader / transcribe / privacy groups; the flat subcommands below are temp-room controls.
    if (await handleVoiceTools(interaction)) return;

    const voiceChannel = interaction.member?.voice?.channel;
    if (!voiceChannel) return interaction.reply(hidden('You need to be in a voice channel to use this command.'));
    const sub = interaction.options.getSubcommand();

    try {
      if (sub === 'info') return await showInfo(interaction, voiceChannel);
      // The rules and what happens: core/voice-room-actions.js, shared with the buttons in the room's chat.
      const { text } = await roomAction(sub, {
        channel: voiceChannel, member: interaction.member,
        value: { rename: () => interaction.options.getString('name', true), limit: () => interaction.options.getInteger('count', true), topic: () => interaction.options.getString('text') }[sub]?.() ?? null,
        targets: ['transfer', 'kick', 'trust', 'untrust'].includes(sub) ? [interaction.options.getUser('user', true)] : [],
      });
      return await interaction.reply(hidden(text));
    } catch (e) {
      logger.error(`[/voice ${sub}] failed for ${interaction.user.tag} in ${voiceChannel.id}: ${e.message}`, { stack: e.stack });
      const reply = hidden(`Something went wrong: ${e.message}`);
      if (interaction.replied || interaction.deferred) return interaction.followUp(reply).catch(() => {});
      return interaction.reply(reply).catch(() => {});
    }
  }
};

async function showInfo(interaction, channel) {
  const room = await loadRoom(channel.id);
  if (!room) return interaction.reply(hidden('This isn\'t a temp voice channel — these controls only work on rooms created from the join-to-create channel.'));
  const ownerMember = await interaction.guild.members.fetch(room.owner_id).catch(() => null);
  const locked = isLocked(channel);
  const trusted = channel.permissionOverwrites.cache
    .filter(o => o.type === 1 /* member */ && o.allow.has(PermissionFlagsBits.Connect) && o.id !== room.owner_id)
    .map(o => `<@${o.id}>`);
  const embed = new EmbedBuilder()
    .setTitle(`🔧 ${channel.name}`)
    .setColor(locked ? 0xED4245 : 0x57F287)
    .addFields(
      { name: 'Owner', value: ownerMember ? `${ownerMember}` : `*owner left — anyone can /voice claim*`, inline: true },
      { name: 'State', value: locked ? '🔒 Locked' : '🔓 Open', inline: true },
      { name: 'User limit', value: channel.userLimit ? String(channel.userLimit) : '∞', inline: true },
      { name: 'Members', value: String(statesIn(interaction.guild, channel.id).length), inline: true },
      { name: 'Trusted', value: trusted.length ? trusted.join(' ') : '*none*', inline: false }
    )
    .setFooter({ text: `Channel ID ${channel.id}` });
  return interaction.reply({ embeds: [embed], flags: 64 });
}
