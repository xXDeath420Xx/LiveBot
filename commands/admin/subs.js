/**
 * /subs — admin management for streamer subscriptions in this guild.
 *
 *   list                    — show currently-departed subscriptions (paused + unseen)
 *   restore mode:all        — undo every departure in this guild
 *   restore mode:except-manual — undo everything EXCEPT subscriptions marked
 *                                 departed_reason='manual' (admin-triggered removals)
 *   rescan                  — alias for /livecheck, scoped to this guild
 *
 * Why both all and except-manual: 'all' is the brute-force "I'm resetting
 * everything after a bot swap"; 'except-manual' respects deliberate staff removals.
 * No retroactive marking — only subscriptions departed AFTER migration 381
 * can be flagged 'manual'. Pre-migration subs are indistinguishable from auto-pauses.
 */
import { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } from 'discord.js';
import { listDeparted, restartSubscriptions } from '../../core/streamer-departure.js';
import { rescanServer, membersText } from '../../core/live-members.js';

const EPHEMERAL = { flags: 64 };

const data = new SlashCommandBuilder()
    .setName('subs')
    .setDescription('Streamer subscription management (admin only)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addSubcommand(sc => sc
        .setName('list')
        .setDescription('List subscriptions currently departed / paused in this server'))
    .addSubcommand(sc => sc
        .setName('restore')
        .setDescription('Restore departed subscriptions')
        .addStringOption(o => o
            .setName('mode').setDescription('Which departed subscriptions to restore').setRequired(true)
            .addChoices(
                { name: 'all — undo every departure', value: 'all' },
                { name: 'except-manual — skip admin-removed subs', value: 'except-manual' },
            )))
    .addSubcommand(sc => sc
        .setName('rescan')
        .setDescription('Force a Twitch/Kick/YouTube live-check for every tracked streamer here'));

async function execute(interaction) {
    const sc = interaction.options.getSubcommand();
    const guildId = interaction.guildId;

    if (sc === 'list') {
        await interaction.deferReply(EPHEMERAL);
        const rows = await listDeparted(guildId);
        if (!rows.length) {
            return interaction.editReply({ content: 'No departed subscriptions in this server.' });
        }
        const summary = rows.slice(0, 25).map(r =>
            `• **${r.username}** (${r.platform}) — gone **${r.days_gone}d**, reason: \`${r.departed_reason || '?'}\``,
        ).join('\n');
        const more = rows.length > 25 ? `\n\n*…and ${rows.length - 25} more*` : '';
        const embed = new EmbedBuilder()
            .setColor(0xe2b23a)
            .setTitle(`🧾 Departed subscriptions (${rows.length})`)
            .setDescription(summary + more);
        return interaction.editReply({ embeds: [embed] });
    }

    if (sc === 'restore') {
        await interaction.deferReply(EPHEMERAL);
        const mode = interaction.options.getString('mode');
        const restored = await restartSubscriptions(guildId, { departedOnly: true, exceptManual: mode === 'except-manual' });
        const embed = new EmbedBuilder()
            .setColor(restored ? 0x4fc38a : 0x7aa2f7)
            .setTitle(restored ? '✅ Subscriptions restored' : 'ℹ️ No subscriptions matched')
            .setDescription([
                `**Mode:** \`${mode}\``,
                `**Restored:** ${restored}`,
                mode === 'except-manual' ? '*Admin-removed (`departed_reason=manual`) subscriptions were left as-is.*' : '',
            ].filter(Boolean).join('\n'));
        return interaction.editReply({ embeds: [embed] });
    }

    if (sc === 'rescan') {
        await interaction.deferReply(EPHEMERAL);
        const result = await rescanServer(guildId, interaction.guild);
        const embed = new EmbedBuilder()
            .setColor(result.announced ? 0x4fc38a : 0x7aa2f7)
            .setTitle(result.announced ? '✅ Rescan complete — found live streamers' : 'ℹ️ Rescan complete — nothing new')
            .setDescription([
                result.scope ? `**${result.scope}** tracked streamer(s) scanned` : 'This server follows nobody yet, so there was no list to scan.',
                result.announced ? `**${result.announced}** newly announced` : 'No streamers newly announced.',
                result.noAnswer ? `${result.noAnswer} gave no answer; the bot asks them again every minute` : '',
                result.errors ? `*${result.errors} error(s) during scan — see logs*` : '',
            ].filter(Boolean).join('\n'));
        const members = membersText(result.members);
        if (members) embed.addFields({ name: 'Live members who are not on the list', value: `${members}\nAdd them on the dashboard: Streamers, "Rescan live".`.slice(0, 1024) });
        if (result.newlyLive?.length) {
            embed.addFields({
                name: 'Just posted',
                value: result.newlyLive.slice(0, 20).map(s => `• **${s.username}** → <#${s.channelId}>`).join('\n'),
            });
        }
        return interaction.editReply({ embeds: [embed] });
    }
}

export default { category: 'admin', data, execute };
