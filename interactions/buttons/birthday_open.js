import { modalForm } from '../../core/modal-form.js';

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

/**
 * 'bday:open' — the panel's "Set my birthday" button. Opens one modal holding
 * month, day and optional year.
 *
 * This replaces the panel's month dropdown. A dropdown on a persistent message
 * keeps showing the month the member picked, and Discord only fires a select
 * interaction when the value CHANGES — so anyone who closed the modal, or got a
 * "Day must be..." error, could not pick that same month again. Nothing reached
 * the bot, nothing was logged; the panel just looked dead. A button fires every
 * time.
 */
export async function handleBirthdayOpen(interaction) {
    await interaction.showModal(modalForm('bday:modal:self', 'Set your birthday', [
        { id: 'month', label: 'Birth month', type: 'select', placeholder: 'Select your birth month',
            options: MONTH_NAMES.map((name, i) => ({ label: name, value: i + 1 })) },
        { id: 'day', label: 'Day (1-31)', placeholder: 'e.g. 15', min: 1, max: 2 },
        { id: 'year', label: 'Birth year (optional)', help: 'Shows your age on your birthday', required: false, placeholder: 'e.g. 1998', max: 4 },
    ]));
}
