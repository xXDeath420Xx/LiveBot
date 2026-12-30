import {
    EmbedBuilder
} from 'discord.js';

import { themeColor } from '../../core/guild-theme.js';
import { actorIn, canReadChannel, refusePostBy } from '../../core/staff-rights.js';
import { modalForm } from '../../core/modal-form.js';

/** Answers, and returns true, when they could not write in that channel themselves: the bot does not post there for them. */
async function cannotPost(interaction, channel) {
    const why = await refusePostBy(interaction, channel);
    if (why) await interaction.reply({ content: why, ephemeral: true });
    return Boolean(why);
}

export async function handleCreate(interaction) {
    if (await cannotPost(interaction, interaction.options.getChannel('channel') || interaction.channel)) return;
    const modal = modalForm(`embed_create_${interaction.options.getChannel('channel')?.id || interaction.channelId}`, 'Create Embed', [
        { id: 'embed_title', label: 'Title', required: false, placeholder: 'Embed title', max: 256 },
        { id: 'embed_description', label: 'Description', help: 'Markdown works here.', type: 'paragraph', required: false, max: 4000 },
        { id: 'embed_color', label: 'Colour', help: 'A hex code such as #5865F2. That one is used when this is empty.', required: false,
            placeholder: '#5865F2', max: 7 },
        { id: 'embed_image', label: 'Picture', help: 'A link to it that begins with https://', required: false,
            placeholder: 'https://example.com/image.png' },
        { id: 'embed_footer', label: 'Footer text', required: false, placeholder: 'Footer text', max: 2048 },
    ]);

    await interaction.showModal(modal);
}

export async function handleQuick(interaction) {
    const title = interaction.options.getString('title');
    const description = interaction.options.getString('description');
    const color = interaction.options.getString('color');
    const image = interaction.options.getString('image');
    const thumbnail = interaction.options.getString('thumbnail');
    const footer = interaction.options.getString('footer');
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    if (await cannotPost(interaction, channel)) return;

    const embed = new EmbedBuilder()
        .setTimestamp();

    if (title) embed.setTitle(title);
    if (description) embed.setDescription(description);
    if (color) {
        const hex = color.startsWith('#') ? color : `#${color}`;
        embed.setColor(parseInt(hex.replace('#', ''), 16));
    } else {
        embed.setColor(themeColor(interaction.guildId, 'primary'));
    }
    if (image) embed.setImage(image);
    if (thumbnail) embed.setThumbnail(thumbnail);
    if (footer) embed.setFooter({ text: footer });

    const msg = await channel.send({ embeds: [embed] });

    return interaction.reply({
        content: `Embed sent to ${channel}! [Jump to message](${msg.url})`,
        ephemeral: true
    });
}

export async function handleEdit(interaction) {
    const messageId = interaction.options.getString('message_id');
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    if (await cannotPost(interaction, channel)) return;

    let message;
    try {
        message = await channel.messages.fetch(messageId);
    } catch {
        return interaction.reply({ content: 'Message not found.', ephemeral: true });
    }

    if (message.author.id !== interaction.client.user.id) {
        return interaction.reply({ content: 'I can only edit my own messages.', ephemeral: true });
    }

    if (!message.embeds || message.embeds.length === 0) {
        return interaction.reply({ content: 'That message has no embeds.', ephemeral: true });
    }

    const existing = message.embeds[0];

    const modal = modalForm(`embed_edit_${channel.id}_${messageId}`, 'Edit Embed', [
        { id: 'embed_title', label: 'Title', required: false, value: existing.title || '', max: 256 },
        { id: 'embed_description', label: 'Description', help: 'Markdown works here.', type: 'paragraph', required: false,
            value: existing.description || '', max: 4000 },
        { id: 'embed_color', label: 'Colour', help: 'A hex code such as #5865F2. That one is used when this is empty.', required: false,
            value: existing.hexColor || '#5865F2', max: 7 },
        { id: 'embed_image', label: 'Picture', help: 'A link to it that begins with https://. Empty: no picture.', required: false,
            value: existing.image?.url || '' },
        { id: 'embed_footer', label: 'Footer text', required: false, value: existing.footer?.text || '', max: 2048 },
    ]);

    await interaction.showModal(modal);
}

export async function handleJson(interaction) {
    const data = interaction.options.getString('data');
    const channel = interaction.options.getChannel('channel') || interaction.channel;
    if (await cannotPost(interaction, channel)) return;

    let parsed;
    try {
        parsed = JSON.parse(data);
    } catch {
        return interaction.reply({ content: 'Invalid JSON. Use a JSON embed generator and paste the output.', ephemeral: true });
    }

    const embed = EmbedBuilder.from(parsed);
    const msg = await channel.send({ embeds: [embed] });

    return interaction.reply({
        content: `Embed sent to ${channel}! [Jump to message](${msg.url})`,
        ephemeral: true
    });
}

export async function handleCopy(interaction) {
    const messageId = interaction.options.getString('message_id');
    const sourceChannel = interaction.options.getChannel('source_channel') || interaction.channel;
    const targetChannel = interaction.options.getChannel('target_channel') || interaction.channel;
    if (await cannotPost(interaction, targetChannel)) return;
    if (!await canReadChannel(await actorIn(interaction.guild, interaction.user.id, { member: interaction.member }), sourceChannel.id)) {
        return interaction.reply({ content: `You cannot read ${sourceChannel} yourself, so nothing can be copied from it.`, ephemeral: true });
    }

    let message;
    try {
        message = await sourceChannel.messages.fetch(messageId);
    } catch {
        return interaction.reply({ content: 'Source message not found.', ephemeral: true });
    }

    if (!message.embeds || message.embeds.length === 0) {
        return interaction.reply({ content: 'That message has no embeds to copy.', ephemeral: true });
    }

    const embeds = message.embeds.map(e => EmbedBuilder.from(e));
    const msg = await targetChannel.send({ embeds });

    return interaction.reply({
        content: `Embed copied to ${targetChannel}! [Jump to message](${msg.url})`,
        ephemeral: true
    });
}
