/*
 * /utilities selfbot: self-bot detection (Raid lockdown page). Until 29 December 2026 it was a group of /protection; Discord takes 8,000
 * characters for one command and /protection was nearly full. core/command-mounts.js puts it under /utilities.
 */
import { SlashCommandBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import { execute } from './protection/selfbot.js';

export default {
    category: 'admin',
    data: new SlashCommandBuilder()
        .setName('selfbot')
        .setDescription('Self-bot and automation detection system')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .setDMPermission(false)
        .addSubcommand(sub => sub.setName('enable').setDescription('Enable self-bot detection'))
        .addSubcommand(sub => sub.setName('disable').setDescription('Disable self-bot detection'))
        .addSubcommand(sub => sub.setName('config').setDescription('Configure self-bot detection settings')
            .addIntegerOption(opt => opt.setName('min_response_time').setDescription('Flag responses faster than this (ms, default: 50)').setMinValue(10).setMaxValue(500))
            .addIntegerOption(opt => opt.setName('burst_threshold').setDescription('Messages in burst window to flag (default: 20)').setMinValue(5).setMaxValue(100))
            .addIntegerOption(opt => opt.setName('burst_window').setDescription('Burst detection window in ms (default: 1000)').setMinValue(100).setMaxValue(5000))
            .addIntegerOption(opt => opt.setName('pattern_threshold').setDescription('Suspicious patterns before action (default: 3)').setMinValue(1).setMaxValue(10))
            .addStringOption(opt => opt.setName('action').setDescription('Action to take when self-bot detected')
                .addChoices({ name: 'Mute (Recommended)', value: 'mute' }, { name: 'Kick', value: 'kick' }, { name: 'Ban', value: 'ban' }, { name: 'Alert only', value: 'alert' }))
            .addChannelOption(opt => opt.setName('alert_channel').setDescription('Channel to send detection alerts').addChannelTypes(ChannelType.GuildText))
            .addIntegerOption(opt => opt.setName('mute_duration').setDescription('Mute duration in minutes (default: 60)').setMinValue(1).setMaxValue(10080))
            .addBooleanOption(opt => opt.setName('purge_messages').setDescription('Purge messages from detected self-bots (default: off)')))
        .addSubcommand(sub => sub.setName('status').setDescription('View current self-bot detection settings'))
        .addSubcommand(sub => sub.setName('exempt').setDescription('Manage exempt roles')
            .addStringOption(opt => opt.setName('action').setDescription('Add or remove exempt role').setRequired(true)
                .addChoices({ name: 'Add role', value: 'add' }, { name: 'Remove role', value: 'remove' }, { name: 'List exempt roles', value: 'list' }))
            .addRoleOption(opt => opt.setName('role').setDescription('Role to add/remove from exemptions')))
        .addSubcommand(sub => sub.setName('check').setDescription('Manually check a user for self-bot behavior')
            .addUserOption(opt => opt.setName('user').setDescription('User to check').setRequired(true)))
        .addSubcommand(sub => sub.setName('history').setDescription('View detection history')
            .addUserOption(opt => opt.setName('user').setDescription('Filter by specific user'))),

    execute,
};
