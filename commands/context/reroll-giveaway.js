/**
 * "Reroll Giveaway" message-context command. Right-click a bot giveaway message → Apps → Reroll Giveaway. Draws new winners from the
 * existing entries, exactly as /manage giveaway reroll does (core/giveaway-manager.js endGiveaway: who can win, the post in the
 * channel, who rerolled it and how often). It does NOT re-open the giveaway or extend its time.
 */
import { ApplicationCommandType, ContextMenuCommandBuilder, PermissionFlagsBits, EmbedBuilder } from 'discord.js';
import pool from '../../utils/db.js';
import { DRAW_PROBLEMS } from '../../core/giveaway-draw.js';

const data = new ContextMenuCommandBuilder()
    .setName('Reroll Giveaway')
    .setType(ApplicationCommandType.Message)
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .setDMPermission(false);

async function execute(interaction) {
    const target = interaction.targetMessage;
    const guild  = interaction.guild;
    if (!guild) return interaction.reply({ content: 'Server only.', ephemeral: true });

    const [[g]] = await pool.execute('SELECT * FROM giveaways WHERE guild_id = ? AND message_id = ?', [guild.id, target.id]);
    if (!g) return interaction.reply({ content: 'That message isn\'t a CertiFried giveaway.', ephemeral: true });
    if (g.is_active) return interaction.reply({ content: 'This giveaway is still running. Wait for it to end first, then reroll.', ephemeral: true });

    await interaction.deferReply({ ephemeral: true });
    const { winners, problem } = await interaction.client.giveawayManager.endGiveaway(g, true, interaction.user);
    if (problem) return interaction.editReply({ content: DRAW_PROBLEMS[problem] });

    const embed = new EmbedBuilder()
        .setColor(0xF1C40F)
        .setTitle('Giveaway re-rolled')
        .setDescription(winners.map(w => `• <@${w}>`).join('\n'))
        .addFields(
            { name: 'Rerolled by', value: `<@${interaction.user.id}>`, inline: true },
            { name: 'Jump to original', value: `[Message](${target.url})`, inline: true },
        )
        .setFooter({ text: `Reroll #${(g.rerolled_count || 0) + 1}` });
    return interaction.editReply({ embeds: [embed] });
}

export { data, execute };
export default { category: 'context', data, execute };
