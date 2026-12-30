import logger from '../../utils/logger.js';
import { stepRefusal } from '../../core/command-access.js';
import { modalForm } from '../../core/modal-form.js';

/**
 * Handle basic panel creation button
 * Shows a modal to gather initial panel configuration
 */
export async function handlePanelCreateBasic(interaction) {
    try {
        const no = await stepRefusal(interaction, 'support', 'panel', 'create');
        if (no) return void await interaction.reply({ content: no, ephemeral: true });
        const modal = modalForm('panel_create_modal', 'Create Ticket Panel', [
            { id: 'panel_name', label: 'Panel Name', placeholder: 'e.g., General Support, Bug Reports', max: 100 },
            { id: 'embed_title', label: 'Embed Title', required: false, value: 'Support Ticket', placeholder: 'Support Ticket', max: 255 },
            { id: 'embed_description', label: 'Embed Description', type: 'paragraph', required: false,
                value: 'Click the button below to create a support ticket. Our team will assist you shortly!',
                placeholder: 'Click the button below to create a support ticket.', max: 1000 },
            { id: 'button_text', label: 'Button Text', required: false, value: 'Create Ticket', placeholder: 'Create Ticket', max: 80 },
            { id: 'button_emoji', label: 'Button Emoji (optional)', help: 'One emoji. One of this server can be written as :name:', required: false,
                placeholder: '🎫', max: 100 },
        ]);

        await interaction.showModal(modal);

    } catch (error) {
        logger.error('[Panel Create Basic Button Error]', error);
        await interaction.reply({
            content: 'An error occurred while showing the panel creation form.',
            ephemeral: true
        }).catch(() => {});
    }
}

export default handlePanelCreateBasic;
