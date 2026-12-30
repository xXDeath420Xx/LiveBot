/*
 * /channel-archive-default — set the default thread auto-archive duration on
 * a text or forum channel. New threads created there inherit this value
 * unless the creator explicitly picks another.
 *
 * Discord enum (minutes): 60 · 1440 (1 day) · 4320 (3 days) · 10080 (1 week).
 *
 * It is a setting of the channel, so Discord asks for Manage Channels (not Manage Threads), and so does this command: in the channel
 * that is changed, where a rule of its own may give or take the permission.
 */
import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    PermissionsBitField,
    MessageFlags,
    ChannelType,
    ThreadAutoArchiveDuration,
} from 'discord.js';
import logger from '../../utils/logger.js';
import { guildChannel } from '../../utils/guild-channel.js';
import { actorIn, refuseAction } from '../../core/staff-rights.js';

const DURATIONS = [
    { name: '1 hour',  value: ThreadAutoArchiveDuration.OneHour  },
    { name: '1 day',   value: ThreadAutoArchiveDuration.OneDay   },
    { name: '3 days',  value: ThreadAutoArchiveDuration.ThreeDays },
    { name: '1 week',  value: ThreadAutoArchiveDuration.OneWeek  },
];

export default {
    category: 'admin',
    ownPermission: true,
    data: new SlashCommandBuilder()
        .setName('channel-archive-default')
        .setDescription('Set the default thread auto-archive duration on a text or forum channel.')
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
        .addChannelOption(o => o
            .setName('channel')
            .setDescription('The parent channel threads are created from')
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildForum, ChannelType.GuildAnnouncement, ChannelType.GuildMedia)
            .setRequired(true))
        .addIntegerOption(o => o
            .setName('duration')
            .setDescription('New default for threads created here')
            .setRequired(true)
            .addChoices(...DURATIONS)),

    async execute(interaction) {
        if (!interaction.inGuild()) {
            return interaction.reply({ content: 'Server-only.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const channel = await guildChannel(interaction.guild, interaction.options.getChannel('channel', true).id);
        const duration = interaction.options.getInteger('duration', true);
        if (!channel) return interaction.editReply({ content: 'I cannot see that channel. Give me the View Channel and Manage Channels permissions there.' });

        const there = channel.permissionsFor(interaction.member);
        const permissions = there?.has(PermissionFlagsBits.ViewChannel) ? there : new PermissionsBitField();
        if (refuseAction(await actorIn(interaction.guild, interaction.user.id, { member: interaction.member, permissions }), 'channel')) {
            return interaction.editReply({ content: `You need the Manage Channels permission in ${channel} to change this.` });
        }

        try {
            await channel.edit({ defaultAutoArchiveDuration: duration }, `Set by ${interaction.user.tag}`);
            const label = DURATIONS.find(d => d.value === duration)?.name ?? `${duration} min`;
            logger.info('[channel-archive-default] updated', {
                guildId: interaction.guild.id, channelId: channel.id,
                minutes: duration, by: interaction.user.id,
            });
            return interaction.editReply({
                content: `${channel} — new threads will auto-archive after **${label}** of inactivity.`,
            });
        } catch (err) {
            if (err?.code === 50013) return interaction.editReply({ content: `I need the Manage Channels permission in ${channel} to change this.` });
            if (err?.code === 50035) return interaction.editReply({ content: `Discord did not accept that length for ${channel}. Try another one.` });
            logger.error('[channel-archive-default] failed', { err: err.message });
            return interaction.editReply({ content: `Failed: ${err.message}` });
        }
    },
};
