import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import logger from '../../utils/logger.js';
import { unfollow } from '../../core/word-alerts.js';

/**
 * `wordalert:<row id>-<row id>…`: the "Stop following" button on a word alert (core/word-alerts.js). Pressed in a private
 * message; only the person's own rows are removed.
 */
export async function handleWordAlertStop(interaction) {
    const ids = String(interaction.customId).split(':')[1]?.split('-').map(Number).filter(Number.isInteger) ?? [];
    let gone;
    try { gone = await unfollow(interaction.user.id, { ids }); } catch (err) {
        logger.warn(`[WordAlerts] Stop failed: ${err.message}`);
        return interaction.reply({ content: 'That did not work. Try again in a minute.', flags: 64 });
    }
    const words = gone.map((r) => `**${r.word}**`);
    const content = words.length ? `You no longer follow ${words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0]} there.` : 'You do not follow that any more.';
    // The way to the message stays, as a button or, in an alert about several, in its lines. The button that has done its work goes.
    const links = (interaction.message?.components ?? []).flatMap((row) => row.components ?? []).filter((c) => c.style === ButtonStyle.Link && c.url);
    if (links.length) return interaction.update({ content, components: [new ActionRowBuilder().addComponents(links.map((c) => ButtonBuilder.from(c)))] });
    const list = String(interaction.message?.content ?? '').split('\n-# ')[0], both = list ? `${list}\n-# ${content}` : content;
    return interaction.update({ content: both.length <= 2000 ? both : content, components: [] });
}

export default { handleWordAlertStop };
