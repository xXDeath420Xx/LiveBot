/**
 * /livecheck — admin-only: force a Twitch live-check for every tracked streamer in this guild.
 *
 * Fires when there's reason to suspect the live-notification system missed something
 * (an EventSub subscription was created after the streamer went live, Helix flaked for
 * a cycle, etc.). Runs the same check pipeline as the scheduled sweep but scoped to
 * this guild's streamers only, and reports what newly fired.
 */
import { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder } from 'discord.js';
import { rescanServer, membersText } from '../../core/live-members.js';

const data = new SlashCommandBuilder()
    .setName('livecheck')
    .setDescription('Force a Twitch / Kick / YouTube live-check for every tracked streamer in this server')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addBooleanOption(o => o.setName('force')
        .setDescription('Bypass cached offline state (default: on). Turn off to only re-check uncached streamers.')
        .setRequired(false));

async function execute(interaction) {
    await interaction.deferReply({ flags: 64 });
    const fresh = interaction.options.getBoolean('force') ?? true;
    try {
        const result = await rescanServer(interaction.guildId, interaction.guild, { fresh });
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
        await interaction.editReply({ embeds: [embed] });
    } catch (err) {
        await interaction.editReply({
            content: `Rescan failed: ${err.message}`,
        });
    }
}

export default { category: 'admin', data, execute };
