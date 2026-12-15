/**
 * Modal handler for joining a password-protected CAH lobby.
 * CustomId: `cah_pwjoin:<gameId>`
 */
import { cahAction } from '../../core/cah-actions.js';
import { cahErrorText } from '../../core/cah-text.js';
import { displayNameFor } from '../../utils/display-name.js';

export async function handleCahPasswordJoin(interaction) {
    const [, gameId] = interaction.customId.split(':');
    const password = interaction.fields.getTextInputValue('password');
    const r = await cahAction('join', {
        gameId,
        userId: interaction.user.id,
        displayName: displayNameFor(interaction.user, interaction.guild),
        password
    });
    if (!r.ok) {
        const reason = r.needsPassword ? 'wrong_password' : r.reason;
        return interaction.reply({ content: `❌ ${cahErrorText(reason, { ...r, guildId: interaction.guildId })}`, ephemeral: true });
    }
    return interaction.reply({ content: '✅ Joined.', ephemeral: true });
}
