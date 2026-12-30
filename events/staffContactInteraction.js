import { Events, EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { themeColor } from '../core/guild-theme.js';
import { modalForm, fieldFiles, fieldText } from '../core/modal-form.js';
import { postLimit, postUploads } from '../core/form-files.js';
import { embedsOf, giveBack, messagesOf, typedIn } from '../core/long-text.js';

export default {
    name: Events.InteractionCreate,
    async execute(interaction) {
        // Handle staff contact buttons
        if (interaction.isButton() && interaction.customId.startsWith('staff_')) {
            await handleStaffButton(interaction);
            return;
        }

        // Handle staff contact modal submissions
        if (interaction.isModalSubmit() && interaction.customId.startsWith('staff_modal_')) {
            await handleStaffModal(interaction);
            return;
        }
    }
};

async function handleStaffButton(interaction) {
    try {
        const buttonId = interaction.customId;
        let modal;

        switch (buttonId) {
            case 'staff_report_user':
                modal = modalForm('staff_modal_report_user', 'Report a User', [
                    { id: 'reported_user', label: 'Who are you reporting?', help: 'Their username or ID, so that staff find the right person.' },
                    { id: 'report_reason', label: 'What did they do?', type: 'paragraph', placeholder: 'Describe the rule violation or issue...',
                        max: 1000 },
                    { id: 'report_evidence', label: 'Evidence (optional)', help: 'Links to the messages, for example.', type: 'paragraph',
                        required: false, max: 500 },
                    { id: 'pictures', label: 'Pictures or files (optional)', help: 'Up to 10. The bot posts them under your report.', type: 'file',
                        required: false, max: 10 },
                    { id: 'anonymous', label: 'Leave my name out', help: 'Staff see the report, but not who sent it.', type: 'check' },
                ]);
                break;

            case 'staff_report_scam':
                modal = modalForm('staff_modal_report_scam', 'Report a Scam', [
                    { id: 'scammer', label: 'Who is the scammer?', help: 'Their username or ID. They do not have to be in this server.' },
                    { id: 'scam_details', label: 'What happened?', type: 'paragraph', placeholder: 'Describe the scam attempt or incident...',
                        max: 1000 },
                    { id: 'scam_evidence', label: 'Evidence', help: 'What shows it: links, payments, or what is on your pictures.',
                        type: 'paragraph', max: 500 },
                    { id: 'pictures', label: 'Pictures or files (optional)', help: 'Up to 10. The bot posts them under your report.', type: 'file',
                        required: false, max: 10 },
                    { id: 'anonymous', label: 'Leave my name out', help: 'Staff see the report, but not who sent it.', type: 'check' },
                ]);
                break;

            case 'staff_contact':
                modal = modalForm('staff_modal_contact', 'Contact Staff', [
                    { id: 'subject', label: 'Subject', placeholder: 'Brief summary of your message', max: 100 },
                    { id: 'message', label: 'Your Message', type: 'paragraph', placeholder: 'What would you like to tell the staff team?', max: 1500 },
                    { id: 'contact_back', label: 'I would like an answer', type: 'check' },
                ]);
                break;

            case 'staff_suggestion':
                modal = modalForm('staff_modal_suggestion', 'Submit a Suggestion', [
                    { id: 'suggestion_title', label: 'Suggestion Title', placeholder: 'Brief title for your idea', max: 100 },
                    { id: 'suggestion_details', label: 'Details', type: 'paragraph', placeholder: 'Describe your suggestion in detail...', max: 1500 },
                ]);
                break;

            default:
                return;
        }

        await interaction.showModal(modal);

    } catch (error) {
        logger.error('[StaffContact] Error handling button:', {
            error: error.message,
            customId: interaction.customId
        });

        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({
                content: 'An error occurred. Please try again.',
                ephemeral: true
            }).catch(() => {});
        }
    }
}

/** What came with a report, under a name of the bot's own: the name of a file can tell who sent an anonymous report. */
const picturesOf = (interaction) => fieldFiles(interaction, 'pictures')
    .map((f, n) => ({ ...f, name: `picture-${n + 1}${/\.[a-z0-9]{1,5}$/i.exec(f.name)?.[0].toLowerCase() ?? ''}` }));

async function handleStaffModal(interaction) {
    try {
        await interaction.deferReply({ ephemeral: true });

        const modalId = interaction.customId;
        const guild = interaction.guild;

        // Get the reports channel from database
        const [configs] = await pool.execute(
            'SELECT reports_channel_id FROM staff_contact_config WHERE guild_id = ?',
            [guild.id]
        );

        if (configs.length === 0) {
            await interaction.editReply(giveBack('Staff contact system is not configured for this server.', typedIn(interaction)));
            return;
        }

        const reportsChannel = guild.channels.cache.get(configs[0].reports_channel_id);
        if (!reportsChannel) {
            await interaction.editReply(giveBack('Reports channel not found. Please contact an admin.', typedIn(interaction)));
            return;
        }

        let embed, rows;   // rows: its fields; long ones go on in more fields and embeds
        let isAnonymous = false;

        switch (modalId) {
            case 'staff_modal_report_user': {
                const reportedUser = interaction.fields.getTextInputValue('reported_user');
                const reason = interaction.fields.getTextInputValue('report_reason');
                const evidence = interaction.fields.getTextInputValue('report_evidence') || 'None provided';
                const anonInput = fieldText(interaction, 'anonymous')?.toLowerCase();
                isAnonymous = anonInput === 'yes' || anonInput === 'y';

                embed = new EmbedBuilder()
                    .setColor(themeColor(interaction.guildId, 'danger'))
                    .setTitle('🚨 User Report')
                    .setTimestamp();
                rows = [
                    { name: 'Reported User', value: reportedUser, inline: true },
                    { name: 'Reported By', value: isAnonymous ? '*Anonymous*' : `${interaction.user} (${interaction.user.tag})`, inline: true },
                    { name: 'Reason', value: reason, inline: false },
                    { name: 'Evidence', value: evidence, inline: false },
                ];
                break;
            }

            case 'staff_modal_report_scam': {
                const scammer = interaction.fields.getTextInputValue('scammer');
                const details = interaction.fields.getTextInputValue('scam_details');
                const evidence = interaction.fields.getTextInputValue('scam_evidence');
                const anonInput = fieldText(interaction, 'anonymous')?.toLowerCase();
                isAnonymous = anonInput === 'yes' || anonInput === 'y';

                embed = new EmbedBuilder()
                    .setColor(0xFEE75C)
                    .setTitle('⚠️ SCAM REPORT')
                    .setTimestamp();
                rows = [
                    { name: 'Alleged Scammer', value: scammer, inline: true },
                    { name: 'Reported By', value: isAnonymous ? '*Anonymous*' : `${interaction.user} (${interaction.user.tag})`, inline: true },
                    { name: 'What Happened', value: details, inline: false },
                    { name: 'Evidence', value: evidence, inline: false },
                ];
                break;
            }

            case 'staff_modal_contact': {
                const subject = interaction.fields.getTextInputValue('subject');
                const message = interaction.fields.getTextInputValue('message');
                const contactBack = fieldText(interaction, 'contact_back')?.toLowerCase();
                const wantsResponse = contactBack === 'yes' || contactBack === 'y';

                embed = new EmbedBuilder()
                    .setColor(themeColor(interaction.guildId, 'primary'))
                    .setTitle('💬 Staff Contact')
                    .setTimestamp();
                rows = [
                    { name: 'From', value: `${interaction.user} (${interaction.user.tag})`, inline: true },
                    { name: 'Wants Response', value: wantsResponse ? 'Yes' : 'No', inline: true },
                    { name: 'Subject', value: subject, inline: false },
                    { name: 'Message', value: message, inline: false },
                ];
                break;
            }

            case 'staff_modal_suggestion': {
                const title = interaction.fields.getTextInputValue('suggestion_title');
                const details = interaction.fields.getTextInputValue('suggestion_details');

                embed = new EmbedBuilder()
                    .setColor(themeColor(interaction.guildId, 'success'))
                    .setTitle('💡 Suggestion')
                    .setTimestamp();
                rows = [
                    { name: 'From', value: `${interaction.user} (${interaction.user.tag})`, inline: true },
                    { name: 'Title', value: title, inline: false },
                    { name: 'Details', value: details, inline: false },
                ];
                break;
            }

            default:
                await interaction.editReply('Unknown form type.');
                return;
        }

        // Send to reports channel
        let report = null;
        for (const embeds of messagesOf(embedsOf(embed, rows, () => new EmbedBuilder().setColor(embed.data.color)))) {
            const sent = await reportsChannel.send({ embeds });
            report ??= sent;
        }
        const files = picturesOf(interaction);
        const { failed } = files.length ? await postUploads(reportsChannel, [{ question: 'With the report above', files }], { limit: postLimit(guild), reply: report }) : { failed: [] };

        // Log the submission
        logger.info('[StaffContact] Submission received', {
            type: modalId,
            guildId: guild.id,
            userId: isAnonymous ? 'anonymous' : interaction.user.id
        });

        // Confirm to user
        await interaction.editReply({
            content: '✅ **Submitted successfully!**\n\nYour message has been sent to the staff team. ' +
                (isAnonymous ? 'Your identity will remain anonymous.' : 'Staff may follow up with you if needed.') +
                (failed.length ? `\n\n${failed.length === 1 ? 'One of your files' : `${failed.length} of your files`} could not be posted. Send the staff a link to it instead.` : '')
        });

    } catch (error) {
        logger.error('[StaffContact] Error handling modal:', {
            error: error.message,
            stack: error.stack,
            customId: interaction.customId
        });

        if (!interaction.replied) {
            await interaction.editReply(giveBack('Your text could not be sent to the staff. Please try again.', typedIn(interaction))).catch(() => {});
        }
    }
}
