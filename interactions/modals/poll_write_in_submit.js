import logger from '../../utils/logger.js';
import PollsManager from '../../core/polls-manager.js';

/** Has anybody else voted for this write-in answer? Its votes were given to the words it has now. */
function votedByOthers(row, index, userId) {
    const place = JSON.parse(row.options).length + index;
    return Object.entries(row.votes ? JSON.parse(row.votes) : {}).some(([id, own]) => id !== userId && [].concat(own).includes(place));
}

/**
 * Handle poll write-in submission
 * Stores the custom answer and allows others to vote on it
 */
export async function handlePollWriteInSubmit(interaction) {
    try {
        await interaction.deferReply({ ephemeral: true });

        // Extract poll ID from custom ID
        const pollId = interaction.customId.replace('poll_write_in_submit_', '');
        const answer = interaction.fields.getTextInputValue('write_in_answer').trim();

        if (!answer || answer.length === 0) {
            await interaction.editReply({ content: 'Please provide a valid answer.' });
            return;
        }

        const manager = interaction.client.pollsManager || new PollsManager(interaction.client);
        // One answer per member: sending another one replaces it, until somebody else has voted for it.
        let chosen = false;
        const poll = await manager.changeActivePoll('id', pollId, (row) => {
            if (!row.allow_write_in || row.guild_id !== interaction.guildId) return null;
            let answers = [];
            try { answers = row.write_in_answers ? JSON.parse(row.write_in_answers) : []; }
            catch (e) { logger.error('[Poll Write-In] Error parsing write_in_answers:', e); }
            const mine = answers.find(w => w.user_id === interaction.user.id);
            chosen = !!mine && mine.answer !== answer && votedByOthers(row, answers.indexOf(mine), interaction.user.id);
            if (chosen) return null;
            if (mine) Object.assign(mine, { answer, updated_at: new Date().toISOString() });
            else answers.push({ user_id: interaction.user.id, answer, created_at: new Date().toISOString() });
            return { write_in_answers: JSON.stringify(answers) };
        });

        if (!poll || poll.guild_id !== interaction.guildId) {
            await interaction.editReply({ content: 'This poll is no longer active.' });
            return;
        }

        if (!poll.allow_write_in) {
            await interaction.editReply({ content: 'Write-in answers are not enabled for this poll.' });
            return;
        }

        if (chosen) {
            await interaction.editReply({ content: 'Others have voted for your answer already, so it stays as it is.' });
            return;
        }

        logger.info(`[Poll Write-In] Answer saved for poll ${pollId}`, { pollId, guildId: poll.guild_id });

        // Redraw through the polls manager — the same renderer votes and edits use
        const votes = {};
        for (const [userId, v] of Object.entries(poll.votes ? JSON.parse(poll.votes) : {})) votes[userId] = [].concat(v);
        await manager.renderPoll(poll, votes);

        await interaction.editReply({
            content: `✅ Your answer "${answer}" has been added to the poll! Other users can now vote on it.`
        });

    } catch (error) {
        logger.error('[Poll Write-In Submit Error]', error);
        await interaction.editReply({
            content: 'An error occurred while submitting your answer.'
        }).catch(() => {});
    }
}
