/*
 * /utilities channel-access: channel permissions given to people one by one, turned into a role. Until 29 December 2026 it was a group of
 * /admin; Discord takes 8,000 characters for one command and /admin was full. core/command-mounts.js puts it under /utilities.
 * What it does is in admin-channelaccess-handler.js.
 */
import { SlashCommandBuilder, PermissionFlagsBits } from 'discord.js';
import { CONVERTIBLE_CHANNEL_TYPES, handleConvert, handleScan, handleWatch, handleWatchList } from './admin-channelaccess-handler.js';

const RUN = { scan: handleScan, convert: handleConvert, watch: handleWatch, 'watch-list': handleWatchList };

export default {
    category: 'admin',
    data: new SlashCommandBuilder()
        .setName('channel-access')
        .setDescription('Replace per-user channel whitelists with a role')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false)
        .addSubcommand(sub =>
            sub.setName('scan').setDescription('List channels that grant access per user instead of by role'))
        .addSubcommand(sub =>
            sub.setName('convert').setDescription('Fold a channel\'s per-user whitelist into a role')
                .addChannelOption(opt => opt.setName('channel').setDescription('The channel whose whitelist should become a role.').addChannelTypes(...CONVERTIBLE_CHANNEL_TYPES).setRequired(true))
                .addRoleOption(opt => opt.setName('role').setDescription('The role that should grant access instead.').setRequired(true))
                .addBooleanOption(opt => opt.setName('dry-run').setDescription('Show what would change without touching anything.'))
                .addBooleanOption(opt => opt.setName('watch').setDescription('Also auto-convert any future per-user grant on this channel.')))
        .addSubcommand(sub =>
            sub.setName('watch').setDescription('Auto-convert future per-user grants on a channel to a role')
                .addChannelOption(opt => opt.setName('channel').setDescription('The channel to watch.').addChannelTypes(...CONVERTIBLE_CHANNEL_TYPES).setRequired(true))
                .addRoleOption(opt => opt.setName('role').setDescription('The role new grants should become (required when enabling).'))
                .addBooleanOption(opt => opt.setName('enabled').setDescription('False stops watching the channel.')))
        .addSubcommand(sub =>
            sub.setName('watch-list').setDescription('Show which channels are being watched')),

    async execute(interaction) {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) return interaction.reply({ content: 'This command requires Administrator permission.', ephemeral: true });
        return RUN[interaction.options.getSubcommand()](interaction);
    },
};
