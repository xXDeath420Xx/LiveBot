import logger from '../../utils/logger.js';
import { resolveStreamerIdentity } from '../../utils/platforms/resolve-identity.js';
import { signUpAccess, signUpStream } from '../../core/stream-signup.js';
import { pausedPlatformText } from '../../core/paused-platforms.js';
import { fieldText } from '../../core/modal-form.js';

const SUPPORTED_PLATFORMS = new Set(['twitch', 'kick', 'youtube', 'tiktok']);

export async function handleStreamSignupSubmit(interaction) {
    try {
        await interaction.deferReply({ ephemeral: true });
        const guildId = interaction.guild.id;
        const userId = interaction.user.id;

        const platformRaw = fieldText(interaction, 'platform').trim().toLowerCase();
        const usernameRaw = interaction.fields.getTextInputValue('username').trim();
        const username = usernameRaw.replace(/^@/, '').replace(/https?:\/\/[^/]+\//i, '').split(/[/?#]/)[0];

        const pausedText = pausedPlatformText(platformRaw);
        if (pausedText) return interaction.editReply(pausedText);
        if (!SUPPORTED_PLATFORMS.has(platformRaw)) {
            return interaction.editReply(`Unsupported platform \`${platformRaw}\`. Try: ${Array.from(SUPPORTED_PLATFORMS).join(', ')}.`);
        }
        if (!username || username.length < 2) {
            return interaction.editReply('That username looks invalid. Please try again.');
        }

        // Asked again: the form can sit open while the settings change.
        const access = await signUpAccess(guildId, userId);
        if (!access) return interaction.editReply('Stream signup is not configured.');
        if (!access.ok) return interaction.editReply('You no longer meet the level requirement.');
        const announceChannelId = access.channelId;

        // Resolve the real platform identity up front — never insert temp_ placeholders.
        const identity = await resolveStreamerIdentity(platformRaw, username);
        if (!identity) {
            return interaction.editReply(`Couldn't find **${platformRaw}:${username}** on ${platformRaw}. Check the username and try again.`);
        }
        const done = await signUpStream({ guildId, userId, platform: platformRaw, identity, channelId: announceChannelId, guild: interaction.guild, member: interaction.member });
        if (!done.added) return interaction.editReply(done.text);

        logger.info(`[stream_signup] ${interaction.user.tag} (${userId}) signed up ${platformRaw}:${username} in guild ${guildId}`);
        await interaction.editReply(`✅ You're now in the shoutout rotation for **${platformRaw}:${username}** — go live and the bot will announce it in <#${announceChannelId}>.`);
    } catch (err) {
        logger.error('[stream_signup_submit] error', { err: err.message, stack: err.stack });
        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: 'Sign-up failed. Ping a mod.', ephemeral: true }).catch(() => {});
        } else {
            await interaction.editReply('Sign-up failed. Ping a mod.').catch(() => {});
        }
    }
}

export default handleStreamSignupSubmit;
