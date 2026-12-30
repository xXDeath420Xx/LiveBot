import logger from '../../utils/logger.js';
import { signUpAccess } from '../../core/stream-signup.js';
import { modalForm } from '../../core/modal-form.js';

export async function handleStreamSignupAdd(interaction) {
    try {
        const access = await signUpAccess(interaction.guild.id, interaction.user.id);
        if (!access) {
            return interaction.reply({ content: 'Stream signup is not configured for this server.', ephemeral: true });
        }
        if (!access.ok) {
            return interaction.reply({
                content: `You need to reach **level ${access.need}** before you can sign up for auto-shoutouts. You're currently level **${access.level}**. Chat around the server to earn XP!`,
                ephemeral: true,
            });
        }

        const modal = modalForm('stream_signup_submit', 'Add your stream', [
            { id: 'platform', label: 'Platform', type: 'select', options: [
                    { label: 'Twitch', value: 'twitch' },
                    { label: 'Kick', value: 'kick' },
                    { label: 'YouTube', value: 'youtube' },
                    { label: 'TikTok', value: 'tiktok' },
                ] },
            { id: 'username', label: 'Your channel/username on that platform', placeholder: 'your_channel_name', min: 2, max: 64 },
        ]);
        await interaction.showModal(modal);
    } catch (err) {
        logger.error('[stream_signup_add] error', { err: err.message, stack: err.stack });
        if (!interaction.replied) await interaction.reply({ content: 'Something went wrong. Try again.', ephemeral: true }).catch(() => {});
    }
}

export default handleStreamSignupAdd;
