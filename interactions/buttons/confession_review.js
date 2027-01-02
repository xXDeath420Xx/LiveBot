import { EmbedBuilder, MessageFlags } from 'discord.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { modalForm, fieldText } from '../../core/modal-form.js';
import { decideConfession, mayReview, plainWords, readWarning, REVIEW_REFUSAL, WARNING_MAX } from '../../core/confession-review.js';

/**
 * The buttons on the card of a waiting confession (core/confession-review.js): cfr:approve:<id>, cfr:reject:<id>, and
 * cfr:warn:<id>, which asks for a content warning in a form (also cfr:warn:<id>) and approves with it.
 * For the people who may decide on the dashboard (Manage Server, or a bot manager role) and for the server's reviewer roles.
 */
const ID = /^\d{1,20}$/;
const only = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });

async function failed(interaction, err, confessionId) {
    logger.error('[Confessions] Review button failed', { guildId: interaction.guildId, confessionId, error: err.message });
    const say = interaction.deferred || interaction.replied ? 'followUp' : 'reply';
    await interaction[say](only('Something went wrong. Try again, or use the Confessions page on the dashboard.')).catch(() => {});
}

/** After the press was acknowledged: decide, and write the outcome on the card. */
async function decideOnCard(interaction, { decision, confessionId, warning = null }) {
    const { guild, guildId } = interaction;
    const result = await decideConfession({ guild, guildId, confessionId, decision, warning });
    if (!result.ok && !result.decided) return interaction.followUp(only(result.error));

    // Decided now, or before by somebody else: the card says so and loses its buttons.
    const state = result.decided ?? (decision === 'approve' ? 'approved' : 'rejected');
    const withWarning = state === 'approved' && result.warning ? result.warning : null;
    const card = EmbedBuilder.from(interaction.message.embeds[0] ?? {})
        .setColor(themeColor(guildId, state === 'approved' ? 'success' : 'danger'))
        .setTitle(`Confession #${result.number}: ${withWarning ? `approved with warning: ${plainWords(withWarning)}` : state}`)
        .setFooter({ text: state !== 'approved' ? 'It was not posted.'
            : withWarning ? 'It is posted in the confession channel, with its text hidden behind the warning.' : 'It is posted in the confession channel.' });
    if (result.ok) card.addFields({ name: 'By', value: `<@${interaction.user.id}>`, inline: true });
    await interaction.editReply({ embeds: [card], components: [], allowedMentions: { parse: [] } });
    if (result.decided) await interaction.followUp(only(result.error));
}

export async function handleConfessionReview(interaction) {
    const [, decision, confessionId] = interaction.customId.split(':');
    try {
        if (!ID.test(confessionId ?? '') || !['approve', 'warn', 'reject'].includes(decision)) return await interaction.reply(only('This button is out of date.'));
        if (!(await mayReview(interaction.guild, interaction.user.id))) return await interaction.reply(only(REVIEW_REFUSAL));
        if (decision === 'warn') {
            // Discord takes a form only as the first answer to a press, so nothing is deferred before it. Sending it decides.
            return await interaction.showModal(modalForm(`cfr:warn:${confessionId}`, 'Approve with a content warning', [
                { id: 'warning', label: 'Content warning', help: 'Members read this above the hidden text. For example: self-harm', max: WARNING_MAX },
            ]));
        }
        await interaction.deferUpdate();
        await decideOnCard(interaction, { decision, confessionId });
    } catch (err) {
        await failed(interaction, err, confessionId);
    }
}

/** The form of "Approve with warning". The server's word and link filters have seen the warning before this runs (core/own-words.js). */
export async function handleConfessionWarning(interaction) {
    const confessionId = interaction.customId.split(':')[2];
    try {
        if (!ID.test(confessionId ?? '') || !interaction.message) return await interaction.reply(only('That review card is gone. Use the Confessions page on the dashboard.'));
        // Asked again: the role may be gone since the form was opened.
        if (!(await mayReview(interaction.guild, interaction.user.id))) return await interaction.reply(only(REVIEW_REFUSAL));
        const read = readWarning(fieldText(interaction, 'warning'));
        if (read.error) return await interaction.reply(only(`${read.error} The confession is still waiting.`));
        await interaction.deferUpdate();
        await decideOnCard(interaction, { decision: 'approve', confessionId, warning: read.warning });
    } catch (err) {
        await failed(interaction, err, confessionId);
    }
}
