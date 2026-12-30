/**
 * `golive_tell:<streamerId>`: "Tell me next time" under a go-live post. The rules are in core/go-live-pings.js.
 */
import { escapeMarkdown } from 'discord.js';
import logger from '../../utils/logger.js';
import { CHOICES_URL, TELL_ME_LABEL, TELL_ME_PREFIX, toggleTellMe } from '../../core/go-live-pings.js';

export function tellMeAnswer(r) {
    if (r.problem === 'off') return 'This server has switched these mentions off.';
    const name = `**${escapeMarkdown(String(r.name))}**`;
    if (r.problem) return `This server does not follow ${name} any more.`;
    return r.chosen
        ? `You will be mentioned in this server when ${name} goes live again. Press **${TELL_ME_LABEL}** once more to stop that. All your choices: <${CHOICES_URL}>`
        : `You will not be mentioned for ${name} any more.`;
}

export async function handleTellMeButton(interaction) {
    if (!interaction.guildId) return interaction.reply({ content: 'This button works in the server only.', flags: 64 });
    try {
        const result = await toggleTellMe({ guildId: interaction.guildId, streamerId: interaction.customId.slice(TELL_ME_PREFIX.length), userId: interaction.user.id });
        return await interaction.reply({ content: tellMeAnswer(result), flags: 64, allowedMentions: { parse: [] } });
    } catch (err) {
        logger.error(`[TellMe] The button failed: ${err.message}`, { guildId: interaction.guildId });
        return interaction.reply({ content: 'That could not be saved. Try again in a minute.', flags: 64 }).catch(() => {});
    }
}

export default { handleTellMeButton };
