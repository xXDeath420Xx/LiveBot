import logger from '../../utils/logger.js';
import { getBugReportSettings, BUG_REPORTS_OFF } from '../../core/bug-report-settings.js';
import { modalForm } from '../../core/modal-form.js';

export async function handleSuggestionFormButton(interaction) {
    try {
        const modal = modalForm('forum_suggestion_submit', 'Submit a Suggestion', [
            { id: 'suggestion_category', label: 'Category', type: 'select',
                options: ['Game Feature', 'Server Improvement', 'Community Event', 'Quality of life', 'Other'] },
            { id: 'suggestion_title', label: 'Title / Brief Summary', placeholder: 'A short, clear summary of your idea', max: 100 },
            { id: 'suggestion_description', label: 'Detailed Description', type: 'paragraph',
                placeholder: 'Explain your suggestion in detail. What would it look like? How would it work?', max: 1500 },
            { id: 'suggestion_benefit', label: 'Why would this benefit the community?', type: 'paragraph',
                placeholder: 'How does this improve the experience for members?', max: 500 },
        ]);

        await interaction.showModal(modal);
    } catch (error) {
        logger.error('[ForumSubmit] Error showing suggestion form', { error: error.message });
        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: 'Something went wrong. Please try again.', ephemeral: true }).catch(() => {});
        }
    }
}

export async function handleBugReportFormButton(interaction) {
    try {
        if (interaction.guildId && !(await getBugReportSettings(interaction.guildId)).accepting) {
            return interaction.reply({ content: BUG_REPORTS_OFF, ephemeral: true });
        }
        const modal = modalForm('forum_bug_report_submit', 'Report a Bug', [
            { id: 'bug_title', label: 'Bug Title', placeholder: 'Brief summary of the issue', max: 100 },
            { id: 'bug_trying', label: 'What were you trying to do?', type: 'paragraph',
                placeholder: 'e.g., I was trying to use the /music play command...', max: 500 },
            { id: 'bug_happened', label: 'What happened instead?', type: 'paragraph',
                placeholder: 'e.g., The bot responded with an error message saying...', max: 500 },
            { id: 'bug_steps', label: 'Steps to Reproduce', type: 'paragraph', required: false,
                placeholder: '1. Go to #channel\n2. Type /command\n3. Click button\n4. Error appears', max: 500 },
            { id: 'bug_severity', label: 'How severe is it?', type: 'radio', options: [
                    { label: 'Low', value: 'low', description: 'A small annoyance' },
                    { label: 'Medium', value: 'medium', description: 'Something does not work as it should' },
                    { label: 'High', value: 'high', description: 'Something important does not work' },
                    { label: 'Critical', value: 'critical', description: 'A core part is broken' },
                ] },
        ]);

        await interaction.showModal(modal);
    } catch (error) {
        logger.error('[ForumSubmit] Error showing bug report form', { error: error.message });
        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: 'Something went wrong. Please try again.', ephemeral: true }).catch(() => {});
        }
    }
}
