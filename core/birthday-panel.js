import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';

/**
 * The birthday sign-up panel: one message with the buttons that interactions/buttons/birthday_open.js, birthday_remove.js
 * and birthday_admin.js answer. Posted by /engage birthday panel and from the Birthdays page.
 */
export function birthdayPanelMessage() {
    const embed = new EmbedBuilder()
        .setColor('#FF69B4')
        .setTitle('🎂 Set Your Birthday')
        .setDescription([
            'Press **Set my birthday**, pick your month, and enter your day (and optionally your year, which shows your age on your birthday). No commands needed!',
            '',
            'Got it wrong? Just press **Set my birthday** again — the new date **replaces** the old one.',
            'Want off the list entirely? Use **Remove my birthday**.',
        ].join('\n'));

    // A button, not a month dropdown: a dropdown on a persistent message keeps the month a
    // member picked, and re-picking the same month fires no interaction — so anyone who
    // closed the modal or hit a validation error was stuck. See interactions/buttons/birthday_open.js.
    const button = (id, label, emoji, style) => new ButtonBuilder().setCustomId(id).setLabel(label).setEmoji(emoji).setStyle(style);
    return {
        embeds: [embed],
        components: [
            new ActionRowBuilder().addComponents(
                button('bday:open', 'Set my birthday', '🎂', ButtonStyle.Primary),
                button('bday:removeself', 'Remove my birthday', '🗑️', ButtonStyle.Danger)),
            new ActionRowBuilder().addComponents(
                button('bday:adminstart', 'Set for a member', '🔧', ButtonStyle.Secondary),
                button('bday:adminremove', 'Remove for a member', '🔧', ButtonStyle.Secondary)),
        ],
        allowedMentions: { parse: [] },
    };
}
