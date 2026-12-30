import { modalForm } from '../../core/modal-form.js';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * Handles both the self month dropdown (customId 'bday:month') and the admin
 * month dropdown ('bday:adminmonth:<userId>'). Opens a modal asking for Day +
 * optional Year; the modal's customId carries the scope, target, and month.
 */
export async function handleBirthdayMonthSelect(interaction) {
    const month = parseInt(interaction.values[0], 10); // 1-12
    const id = interaction.customId;
    let modalCustomId;
    if (id.startsWith('bday:adminmonth:')) {
        const targetUserId = id.slice('bday:adminmonth:'.length);
        modalCustomId = `bday:modal:admin:${targetUserId}:${month}`;
    } else {
        modalCustomId = `bday:modal:self:${month}`;
    }

    const modal = modalForm(modalCustomId, `Birthday — ${MONTH_NAMES[month - 1]}`, [
        { id: 'day', label: 'Day (1-31)', placeholder: 'e.g. 15', min: 1, max: 2 },
        { id: 'year', label: 'Birth year (optional)', help: 'Shows your age on your birthday', required: false, placeholder: 'e.g. 1998', max: 4 },
    ]);
    await interaction.showModal(modal);
}
