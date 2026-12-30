import logger from '../../utils/logger.js';
import {
    isSuggestionStaff, getSuggestionConfig, getSuggestion, approveSuggestion, rejectSuggestion,
} from '../../core/suggestion-review.js';
import { suggestionLabel } from '../../core/suggestion-number.js';
import { modalForm } from '../../core/modal-form.js';

/**
 * The Approve / Reject buttons on a suggestion's review card (core/suggestion-review.js).
 * customIds: sgr:approve:<id>, sgr:reject:<id>; Reject opens sgr:rejectmodal:<id> for the reason,
 * which /engage suggest reject also requires.
 */
export async function handleSuggestionReviewButton(interaction) {
    const [, action, rawId] = interaction.customId.split(':');
    const suggestionId = Number.parseInt(rawId, 10);
    try {
        const config = await getSuggestionConfig(interaction.guildId);
        if (!isSuggestionStaff(interaction.member, config)) {
            await interaction.reply({ content: 'You need **Manage Server** or the suggestions staff role to review suggestions.', ephemeral: true });
            return;
        }
        const suggestion = await getSuggestion(interaction.guildId, suggestionId);
        if (!suggestion) {
            await interaction.reply({ content: 'Suggestion not found.', ephemeral: true });
            return;
        }

        if (action === 'reject') {
            const modal = modalForm(`sgr:rejectmodal:${suggestionId}`, `Reject suggestion ${suggestionLabel(suggestion)}`, [
                { id: 'reason', label: 'Reason', help: 'It is sent to the member.', type: 'paragraph', max: 1000 },
            ]);
            await interaction.showModal(modal);
            return;
        }

        await interaction.deferReply({ ephemeral: true });
        const result = await approveSuggestion({
            client: interaction.client, guild: interaction.guild, suggestionId, reviewerId: interaction.user.id,
        });
        await interaction.editReply({
            content: result.ok ? `Suggestion ${suggestionLabel(suggestion)} approved${result.posted ? ' and posted for voting' : ''}.` : result.error,
        });
    } catch (err) {
        logger.error('[Suggestions] Review button failed', { guildId: interaction.guildId, suggestionId, error: err.message });
        const say = interaction.deferred ? 'editReply' : 'reply';
        await interaction[say]({ content: 'Something went wrong. Try again, or use the dashboard.', ephemeral: true }).catch(() => {});
    }
}

export async function handleSuggestionRejectModal(interaction) {
    const suggestionId = Number.parseInt(interaction.customId.split(':')[2], 10);
    try {
        const config = await getSuggestionConfig(interaction.guildId);
        if (!isSuggestionStaff(interaction.member, config)) {
            await interaction.reply({ content: 'You need **Manage Server** or the suggestions staff role to review suggestions.', ephemeral: true });
            return;
        }
        await interaction.deferReply({ ephemeral: true });
        const reason = interaction.fields.getTextInputValue('reason').trim();
        const result = await rejectSuggestion({
            client: interaction.client, guild: interaction.guild, suggestionId, reviewerId: interaction.user.id, reason,
        });
        const label = result.ok ? suggestionLabel(await getSuggestion(interaction.guildId, suggestionId)) : null;
        await interaction.editReply({ content: result.ok ? `Suggestion ${label} rejected.` : result.error });
    } catch (err) {
        logger.error('[Suggestions] Reject modal failed', { guildId: interaction.guildId, suggestionId, error: err.message });
        const say = interaction.deferred ? 'editReply' : 'reply';
        await interaction[say]({ content: 'Something went wrong. Try again, or use the dashboard.', ephemeral: true }).catch(() => {});
    }
}
