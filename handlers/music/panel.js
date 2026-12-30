import { PermissionsBitField } from 'discord.js';
import { getPanel, postPanel, removePanel } from '../../core/music-panel.js';
import { musicOffNote } from '../../utils/music_helpers.js';
import logger from '../../utils/logger.js';

export async function handleCreate(interaction) {
  // One panel per server — any member could otherwise delete it or move it to their channel.
  if (!interaction.member?.permissions?.has(PermissionsBitField.Flags.ManageGuild)) {
    return interaction.reply({ content: 'You need the **Manage Server** permission to manage the music panel.', ephemeral: true });
  }
  const guildId = interaction.guild.id;

  try {
    if (await getPanel(guildId)) {
      await interaction.reply({
        content: 'A music panel already exists in this server. Please use `/music panel delete` first.',
        ephemeral: true
      });
      return;
    }

    await interaction.deferReply({ ephemeral: true });

    await postPanel(interaction.client, interaction.channel);
    await interaction.editReply({ content: `Music panel created successfully!${await musicOffNote(guildId)}` });
  } catch (error) {
    logger.error('[Music Panel Create Error]', error);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content: 'An error occurred while creating the music panel.' });
    } else {
      await interaction.reply({
        content: 'An error occurred while creating the music panel.',
        ephemeral: true
      });
    }
  }
}

export async function handleDelete(interaction) {
  // One panel per server — any member could otherwise delete it or move it to their channel.
  if (!interaction.member?.permissions?.has(PermissionsBitField.Flags.ManageGuild)) {
    return interaction.reply({ content: 'You need the **Manage Server** permission to manage the music panel.', ephemeral: true });
  }
  const guildId = interaction.guild.id;

  try {
    await interaction.deferReply({ ephemeral: true });
    const removed = await removePanel(interaction.client, guildId);
    await interaction.editReply({ content: removed ? 'Music panel deleted successfully.' : 'No music panel found to delete.' });

  } catch (error) {
    logger.error('[Music Panel Delete Error]', error);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content: 'An error occurred while deleting the music panel.' });
    } else {
      await interaction.reply({
        content: 'An error occurred while deleting the music panel.',
        ephemeral: true
      });
    }
  }
}
