/*
 * /utilities forum: rules for new posts, per forum channel (core/forum-manager.js applies them). Until 29 December 2026 it was a group
 * of /admin; Discord takes 8,000 characters for one command and /admin was full. core/command-mounts.js puts it under /utilities.
 */
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import { handleForum } from './admin-forum-handler.js';

export default {
    category: 'admin',
    data: new SlashCommandBuilder()
        .setName('forum')
        .setDescription('Automatic rules for forum channels')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false)
        .addSubcommand(sub =>
            sub.setName('setup').setDescription('Set the rules applied to new posts in a forum')
                .addChannelOption(opt =>
                    opt.setName('forum').setDescription('The forum channel these rules apply to')
                        .addChannelTypes(ChannelType.GuildForum).setRequired(true))
                .addBooleanOption(opt =>
                    opt.setName('require-tag').setDescription('Delete posts made without a tag, and tell the author why'))
                .addIntegerOption(opt =>
                    opt.setName('slowmode').setDescription('Slowmode on new posts, in seconds (0 to clear)')
                        .setMinValue(0).setMaxValue(21600))
                .addIntegerOption(opt =>
                    opt.setName('auto-archive').setDescription('Archive a post after this long with no activity')
                        .addChoices(
                            { name: '1 hour', value: 60 },
                            { name: '1 day', value: 1440 },
                            { name: '3 days', value: 4320 },
                            { name: '1 week', value: 10080 },
                        ))
                .addBooleanOption(opt =>
                    opt.setName('lock-on-archive').setDescription('Lock a post once it archives'))
                .addStringOption(opt =>
                    opt.setName('reaction').setDescription('Emoji the bot adds to every new post (blank to clear)')))
        .addSubcommand(sub =>
            sub.setName('disable').setDescription('Stop applying rules to a forum')
                .addChannelOption(opt =>
                    opt.setName('forum').setDescription('The forum channel')
                        .addChannelTypes(ChannelType.GuildForum).setRequired(true)))
        .addSubcommand(sub =>
            sub.setName('list').setDescription('Show the forum rules configured in this server')),

    async execute(interaction) {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) return interaction.reply({ content: 'This command requires Administrator permission.', ephemeral: true });
        return handleForum(interaction, interaction.options.getSubcommand());
    },
};
