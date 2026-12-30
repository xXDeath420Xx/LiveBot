import { EmbedBuilder, MessageFlags } from 'discord.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { liveConfigAccess } from '../../core/protection-exempt.js';
import { decideConfession } from '../../core/confession-review.js';

/**
 * Approve / Reject on the card of a waiting confession (core/confession-review.js): cfr:approve:<id>, cfr:reject:<id>.
 * For the people who may do the same on the dashboard (Manage Server, or a bot manager role).
 */
export async function handleConfessionReview(interaction) {
    const [, decision, confessionId] = interaction.customId.split(':');
    const { guild, guildId } = interaction;
    try {
        if (!(await liveConfigAccess(guild, interaction.user.id)).ok) {
            return await interaction.reply({ content: 'You need **Manage Server** to approve or reject confessions.', flags: MessageFlags.Ephemeral });
        }
        await interaction.deferUpdate();
        const result = await decideConfession({ guild, guildId, confessionId, decision });
        if (!result.ok && !result.decided) {
            return await interaction.followUp({ content: result.error, flags: MessageFlags.Ephemeral });
        }

        // Decided now, or before on the dashboard: the card says so and loses its buttons.
        const state = result.decided ?? (decision === 'approve' ? 'approved' : 'rejected');
        const card = EmbedBuilder.from(interaction.message.embeds[0] ?? {})
            .setColor(themeColor(guildId, state === 'approved' ? 'success' : 'danger'))
            .setTitle(`Confession #${result.number}: ${state}`)
            .setFooter({ text: state === 'approved' ? 'It is posted in the confession channel.' : 'It was not posted.' });
        if (result.ok) card.addFields({ name: 'By', value: `<@${interaction.user.id}>`, inline: true });
        await interaction.editReply({ embeds: [card], components: [], allowedMentions: { parse: [] } });
        if (result.decided) await interaction.followUp({ content: result.error, flags: MessageFlags.Ephemeral });
    } catch (err) {
        logger.error('[Confessions] Review button failed', { guildId, confessionId, error: err.message });
        const say = interaction.deferred || interaction.replied ? 'followUp' : 'reply';
        await interaction[say]({ content: 'Something went wrong. Try again, or use the Confessions page on the dashboard.', flags: MessageFlags.Ephemeral }).catch(() => {});
    }
}
