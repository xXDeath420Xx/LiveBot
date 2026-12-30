import logger from '../../utils/logger.js';
import { createTicket } from '../buttons/ticket_create.js';
import { collectFormAnswers, collectFormFiles, validateFormAnswers, MODAL_FIELD_LIMIT } from '../../core/form-questions.js';
import { postLimit, tooLarge } from '../../core/form-files.js';
import { giveBack, typedIn } from '../../core/long-text.js';
import { loadForm } from '../../core/form-flow.js';

/**
 * Handle ticket form modal submission
 * @param {ModalSubmitInteraction} interaction
 */
export async function handleTicketFormSubmit(interaction) {
    try {
        // Extract form ID and panel ID from custom ID
        // Format: ticket_form_submit_{formId}_{panelId}
        const parts = interaction.customId.split('_');
        const formId = parts[3];
        const panelId = parts[4] || null;

        // Read back exactly the questions the modal was built from — same ordering, same limit —
        // so a select/picker answer is decoded as a select and not fetched as a text input.
        const loaded = await loadForm(interaction.guild.id, formId);
        if (!loaded) {
            await interaction.reply({ ...giveBack('This form no longer exists. Click the button on the panel again.', typedIn(interaction)), ephemeral: true });
            return;
        }
        const questions = loaded.questions.slice(0, MODAL_FIELD_LIMIT);

        const responses = collectFormAnswers(interaction, questions);

        const uploads = collectFormFiles(interaction, questions);
        const problems = [...validateFormAnswers(responses, questions), ...uploads.flatMap(u => tooLarge(u.files, postLimit(interaction.guild)))];
        if (problems.length > 0) {
            await interaction.reply({
                ...giveBack(`Your ticket wasn't created:\n${problems.map(p => `\u2022 ${p}`).join('\n')}\n\nClick the button again to retry.`, responses),
                ephemeral: true
            });
            return;
        }

        // Create the ticket with form responses and panel config
        await createTicket(interaction, JSON.stringify(responses), formId, panelId, uploads);

    } catch (error) {
        logger.error('[Ticket Form Submit Error]', error);
        await interaction.reply({
            ...giveBack('An error occurred while submitting your form. Please try again later.', typedIn(interaction)),
            ephemeral: true
        }).catch(() => {});
    }
}

export default handleTicketFormSubmit;
