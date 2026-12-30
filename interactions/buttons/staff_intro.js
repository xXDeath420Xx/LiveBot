import logger from '../../utils/logger.js';
import { privateValue } from '../../core/private-values.js';
import { modalForm } from '../../core/modal-form.js';

/** The staff roles of the server this form is for, and its name; elsewhere nobody may (config/private/values.js). */
export const STAFF_INTRO = privateValue('staffIntro', { name: 'the team', roles: [] });

export const mayIntroduce = (member) => member.roles.cache.some(r => STAFF_INTRO.roles.includes(r.id));

export async function handleStaffIntroButton(interaction) {
    try {
        if (!mayIntroduce(interaction.member)) {
            return await interaction.reply({ content: 'Only staff members can submit introductions.', ephemeral: true });
        }

        const modal = modalForm('staff_intro_submit', 'Staff Introduction', [
            { id: 'staff_name', label: 'Your Name / In-Game Alias', placeholder: 'e.g., CertiFried', max: 50 },
            { id: 'staff_role', label: 'Your Role on the Team', placeholder: 'e.g., Head Admin, Developer, Moderator', max: 100 },
            { id: 'staff_duties', label: 'What Do You Do?', type: 'paragraph', placeholder: 'e.g., I handle moderation, community events, and...',
                max: 500 },
            { id: 'staff_tenure', label: `How Long Have You Been with ${STAFF_INTRO.name}?`, placeholder: 'e.g., Since day one, 6 months, etc.', max: 100 },
            { id: 'staff_funfact', label: 'Fun Fact About You', type: 'paragraph', required: false,
                placeholder: 'Something the community might not know...', max: 300 },
        ]);

        await interaction.showModal(modal);
    } catch (error) {
        logger.error('[StaffIntro] Error showing modal', { error: error.message, stack: error.stack });
        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: 'Something went wrong. Please try again.', ephemeral: true }).catch(() => {});
        }
    }
}
