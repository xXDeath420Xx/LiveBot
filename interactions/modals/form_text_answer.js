/**
 * A typed answer, or uploaded files, from the stepper's one-field modal — `formq_mod_<sessionId>_<questionId>`.
 *
 * The modal carried a single input with a short generic heading, because the question it answers
 * was displayed in full in the message behind it.
 */
import { ComponentType } from 'discord.js';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { getSession, saveAnswer, setStep, renderStep, loadForm } from '../../core/form-flow.js';
import { uploadsOf } from '../../core/form-questions.js';
import { postLimit, tooLarge } from '../../core/form-files.js';

export async function handleFormTextAnswer(interaction) {
    try {
        const [, , sessionId, questionId] = interaction.customId.split('_');
        const session = await getSession(sessionId, interaction.user.id);
        if (!session) {
            return interaction.reply({
                content: 'That form session has expired — click the panel button to start again.',
                ephemeral: true
            });
        }

        const [[question]] = await pool.execute(
            'SELECT * FROM ticket_form_questions WHERE question_id = ?', [questionId]);
        if (!question) {
            return interaction.reply({ content: 'That question has been removed.', ephemeral: true });
        }

        // Files wait with the form until it is sent: only their name, size and Discord's link (core/form-files.js).
        const files = interaction.fields.getField('answer').type === ComponentType.FileUpload ? uploadsOf(interaction.fields.getUploadedFiles('answer')) : null;
        if (files) {
            const problems = tooLarge(files, postLimit(interaction.guild));
            if (problems.length) return interaction.reply({ content: problems.join('\n').slice(0, 2000), ephemeral: true });
        }
        const value = files ? '' : interaction.fields.getTextInputValue('answer') ?? '';

        // Discord has no numeric input, so 'number' is checked here rather than pretended at.
        if (question.question_type === 'number' && value.trim() && !/^-?\d+(\.\d+)?$/.test(value.trim())) {
            return interaction.reply({
                content: `**${question.question_text}** must be a number — press the button again and re-enter it.`,
                ephemeral: true
            });
        }

        await saveAnswer(session, question.question_id, files ?? value.trim());

        const loaded = await loadForm(interaction.guild.id, session.form_id);
        await setStep(session, Math.min(loaded.questions.length, session.step + 1));
        await interaction.update(renderStep({ ...loaded, session, guild: interaction.guild }));
    } catch (error) {
        logger.error('[Form Text Answer Error]', error);
        await interaction.reply({ content: 'Could not save that answer.', ephemeral: true }).catch(() => {});
    }
}

export default handleFormTextAnswer;
