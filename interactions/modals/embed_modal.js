/*
 * The two forms of /admin embed: `embed_create_<channelId>` posts a new embed, `embed_edit_<channelId>_<messageId>` changes one.
 * One embed is one message, so what does not fit in it cannot go on in another: then nothing is posted, and the text goes back.
 */
import { EmbedBuilder } from 'discord.js';
import logger from '../../utils/logger.js';
import { themeColor } from '../../core/guild-theme.js';
import { stepRefusal } from '../../core/command-access.js';
import { refusePostBy } from '../../core/staff-rights.js';
import { embedLength, giveBack, typedIn } from '../../core/long-text.js';

const MOST = 6000;

/** Why this person may not post this embed there, or null: the form names the channel, and it can be sent without the command. */
const refusal = async (interaction, sub, channel) => await stepRefusal(interaction, 'admin', 'embed', sub)
    || refusePostBy(interaction, channel);

const isLink = (text) => { try { return ['http:', 'https:'].includes(new URL(text).protocol); } catch { return false; } };

/** What the form describes: { embed }, or { problem } in a sentence. */
function read(interaction) {
    const [title, description, colour, image, footer] = ['title', 'description', 'color', 'image', 'footer']
        .map((id) => interaction.fields.getTextInputValue(`embed_${id}`)?.trim() || null);
    if (!title && !description) return { problem: 'You must provide at least a title or description.' };
    if (image && !isLink(image)) return { problem: 'The picture has to be a link that begins with https://.' };

    const hex = parseInt((colour || '#5865F2').replace('#', ''), 16);
    const embed = new EmbedBuilder().setTimestamp().setColor(Number.isNaN(hex) ? themeColor(interaction.guildId, 'primary') : hex);
    if (title) embed.setTitle(title);
    if (description) embed.setDescription(description);
    if (image) embed.setImage(image);
    if (footer) embed.setFooter({ text: footer });
    const length = embedLength(embed);
    if (length > MOST) return { problem: `Title, description and footer have ${length} characters together, and Discord takes ${MOST} in one embed. Shorten them by ${length - MOST}.` };
    return { embed };
}

/** `act(embed, channel)` posts or changes it and returns what to say. `failed`: how the sentence begins when Discord refuses. */
async function handle(interaction, sub, channelId, failed, act) {
    const back = (sentence) => interaction.reply({ ...giveBack(sentence, typedIn(interaction)), ephemeral: true });
    const { embed, problem } = read(interaction);
    if (problem) return back(`${problem} Nothing was posted.`);
    let content;
    try {
        const channel = await interaction.guild.channels.fetch(channelId);
        const no = await refusal(interaction, sub, channel);
        if (no) return back(no);
        content = await act(embed, channel);
    } catch (error) {
        logger.error(`[EmbedModal] ${failed}:`, error);
        return back(`${failed}: ${error.message}.`.slice(0, 1800));
    }
    return interaction.reply({ content, ephemeral: true });
}

export const handleEmbedCreate = (interaction) => handle(interaction, 'create', interaction.customId.replace('embed_create_', ''), 'Failed to send embed', async (embed, channel) => {
    const message = await channel.send({ embeds: [embed] });
    return `Embed sent to ${channel}! [Jump to message](${message.url})`;
});

export const handleEmbedEdit = (interaction) => {
    const [channelId, messageId] = interaction.customId.replace('embed_edit_', '').split('_');
    return handle(interaction, 'edit', channelId, 'Failed to edit embed', async (embed, channel) => {
        const message = await channel.messages.fetch(messageId);
        await message.edit({ embeds: [embed] });
        return `Embed updated! [Jump to message](${message.url})`;
    });
};
