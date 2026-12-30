import { SlashCommandBuilder, PermissionsBitField, EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { resolvePeople } from '../../core/user-resolve.js';
import { SHOUTOUT_DAYS } from '../../core/streamer-departure.js';
import { addShoutouts, clearShoutouts, listShoutouts, shoutoutChannel } from '../../core/shoutout-list.js';

export default {
    category: 'admin',
    data: new SlashCommandBuilder()
        .setName('shoutout')
        .setDescription('Manage the auto-shoutout system')
        .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)

        .addSubcommand(sub =>
            sub.setName('clear')
                .setDescription('Remove all non-permanent streamers from the shoutout list')
        )

        .addSubcommand(sub =>
            sub.setName('add')
                .setDescription('Add Twitch usernames to the shoutout list for a 30-day rotation')
                .addStringOption(opt =>
                    opt.setName('usernames')
                        .setDescription('Comma-separated Twitch usernames (e.g. user1, user2, user3)')
                        .setRequired(true)
                )
                .addStringOption(opt =>
                    opt.setName('message')
                        .setDescription('Custom go-live message for all (vars: {username}, {game}, {url}, {title})')
                        .setRequired(false)
                )
        )

        .addSubcommand(sub =>
            sub.setName('list')
                .setDescription('Show all current shoutout subscriptions')
        )

        .addSubcommand(sub =>
            sub.setName('leaderboard')
                .setDescription('View community support points leaderboard')
                .addStringOption(opt =>
                    opt.setName('month')
                        .setDescription('Month to view (YYYY-MM format, defaults to current month)')
                        .setRequired(false)
                )
                .addUserOption(opt =>
                    opt.setName('user')
                        .setDescription('Show a specific user\'s stats')
                        .setRequired(false)
                )
        ),

    async execute(interaction) {
        const sub = interaction.options.getSubcommand();
        const guildId = interaction.guild.id;

        await interaction.deferReply({ ephemeral: true });

        const shoutoutChannelId = await shoutoutChannel(guildId);
        if (!shoutoutChannelId) {
            return interaction.editReply('No shoutout channel configured. Set up the community support system first.');
        }

        if (sub === 'list') {
            return handleList(interaction, guildId, shoutoutChannelId);
        } else if (sub === 'clear') {
            return handleClear(interaction, guildId, shoutoutChannelId);
        } else if (sub === 'add') {
            return handleAdd(interaction, guildId, shoutoutChannelId);
        } else if (sub === 'leaderboard') {
            return handleLeaderboard(interaction, guildId);
        }
    }
};

async function handleList(interaction, guildId, shoutoutChannelId) {
    const subs = await listShoutouts(guildId, shoutoutChannelId);

    if (subs.length === 0) {
        return interaction.editReply('No streamers in the shoutout list.');
    }

    const permanent = subs.filter(s => s.permanent);
    const rotating = subs.filter(s => !s.permanent);

    let desc = '';
    if (permanent.length > 0) {
        desc += '**Permanent:**\n' + permanent.map(s => `\u2B50 ${s.username}`).join('\n') + '\n\n';
    }
    if (rotating.length > 0) {
        desc += '**Rotation (removable):**\n' + rotating.map(s => `\u25CB ${s.username}${s.shoutout_until ? `, until <t:${Math.floor(new Date(s.shoutout_until).getTime() / 1000)}:D>` : ''}`).join('\n');
    }

    const embed = new EmbedBuilder()
        .setColor(0x9146FF)
        .setTitle('Auto-Shoutout List')
        .setDescription(desc.slice(0, 4096))
        .setFooter({ text: `${subs.length} total (${permanent.length} permanent, ${rotating.length} rotation)` });

    return interaction.editReply({ embeds: [embed] });
}

async function handleClear(interaction, guildId, shoutoutChannelId) {
    const names = await clearShoutouts(guildId, shoutoutChannelId);
    if (names.length === 0) {
        return interaction.editReply('No non-permanent streamers to remove. Only permanent entries exist.');
    }
    logger.info(`[Shoutout] Cleared ${names.length} non-permanent subscriptions in guild ${guildId}`);

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'danger'))
        .setTitle('Shoutout List Cleared')
        .setDescription(`Removed **${names.length}** non-permanent streamer(s):\n${names.join(', ')}`.slice(0, 4096))
        .setFooter({ text: 'Permanent streamers were not affected' });

    return interaction.editReply({ embeds: [embed] });
}

async function handleAdd(interaction, guildId, shoutoutChannelId) {
    const usernamesRaw = interaction.options.getString('usernames');
    const { error, added, existing, failed } = await addShoutouts(guildId, shoutoutChannelId, usernamesRaw, interaction.options.getString('message') || null);
    if (error) return interaction.editReply(`${error}\nNothing was added.`);

    let desc = '';
    if (added.length > 0) {
        desc += `**Added (${added.length}):**\n${added.join(', ')}\n\n`;
    }
    if (existing.length > 0) {
        desc += `**Already in list (${existing.length}):**\n${existing.join(', ')}\n\n`;
    }
    if (failed.length > 0) {
        desc += `**Failed (${failed.length}):**\n${failed.map(f => `${f.username}: ${f.reason}`).join('\n')}`;
    }

    const embed = new EmbedBuilder()
        .setColor(added.length > 0 ? 0x57F287 : 0xED4245)
        .setTitle('Shoutout Add Results')
        .setDescription(desc)
        .setFooter({ text: `They stay for ${SHOUTOUT_DAYS} days. /alerts shoutout clear takes them off earlier` });

    return interaction.editReply({ embeds: [embed] });
}

async function handleLeaderboard(interaction, guildId) {
    const { getLeaderboard, getUserStats } = await import('../../core/community-support-manager.js');

    const monthRaw = interaction.options.getString('month');
    const targetUser = interaction.options.getUser('user');

    // Validate/default month
    let monthKey;
    if (monthRaw) {
        if (!/^\d{4}-\d{2}$/.test(monthRaw)) {
            return interaction.editReply('Invalid month format. Use YYYY-MM (e.g. 2026-02).');
        }
        monthKey = monthRaw;
    } else {
        const now = new Date();
        monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }

    const [year, month] = monthKey.split('-');
    const monthName = new Date(parseInt(year), parseInt(month) - 1).toLocaleString('en-US', { month: 'long', year: 'numeric' });

    // Single user stats
    if (targetUser) {
        const stats = await getUserStats(guildId, targetUser.id, monthKey);

        const embed = new EmbedBuilder()
            .setColor(0x9146FF)
            .setTitle('Community Support Stats')
            .setDescription(`Stats for <@${targetUser.id}> in **${monthName}**`)
            .setThumbnail(targetUser.displayAvatarURL({ size: 64 }))
            .addFields(
                { name: 'Total Points', value: `**${stats.total_points || 0}**`, inline: true },
                { name: 'Raids', value: `${stats.raid_count || 0}`, inline: true },
                { name: 'Supports', value: `${stats.support_count || 0}`, inline: true },
                { name: 'Total Entries', value: `${stats.total_entries || 0}`, inline: true }
            );

        return interaction.editReply({ embeds: [embed] });
    }

    // Full leaderboard
    const leaderboard = await getLeaderboard(guildId, monthKey, 10);

    if (leaderboard.length === 0) {
        const embed = new EmbedBuilder()
            .setColor(0x9146FF)
            .setTitle('Community Support Leaderboard')
            .setDescription(`No entries for **${monthName}** yet.`);
        return interaction.editReply({ embeds: [embed] });
    }

    // Resolve display names
    const entries = [];
    const { users } = await resolvePeople(interaction.guild, interaction.client, leaderboard.map((e) => e.user_id));
    for (let i = 0; i < leaderboard.length; i++) {
        const entry = leaderboard[i];
        const displayName = users[entry.user_id]?.displayName ?? `<@${entry.user_id}>`;

        const rankBadge = i === 0 ? '\uD83E\uDD47' : i === 1 ? '\uD83E\uDD48' : i === 2 ? '\uD83E\uDD49' : `\`${i + 1}.\``;
        entries.push(
            `${rankBadge} **${displayName}** — **${entry.total_points}** pts *(${entry.raid_count} raids, ${entry.support_count} supports)*`
        );
    }

    const embed = new EmbedBuilder()
        .setColor(0x9146FF)
        .setTitle('Community Support Leaderboard')
        .setDescription(`**${monthName}**\n\n${entries.join('\n')}`)
        .setFooter({ text: `Top ${leaderboard.length} supporters` });

    return interaction.editReply({ embeds: [embed] });
}
