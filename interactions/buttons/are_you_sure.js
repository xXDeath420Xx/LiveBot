/*
 * "Are you sure?" before something that cannot be undone.
 *
 *   await askFirst(interaction, 'pet', 'Let Rex go? ...', { yes: 'Let go' });        the question with two buttons
 *
 * custom id: sure:<yes|no>:<what>:<who asked>:<asked at, in seconds>:<arg>. Everything the answer needs is in it, so it still works after
 * a restart. Only the member who asked can answer, for ten minutes. What happens then is the function in ACTIONS: it checks again
 * whether it may (time has passed) and answers with the sentence to show.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import logger from '../../utils/logger.js';

const MINUTES = 10;
const EPHEMERAL = { flags: MessageFlags.Ephemeral };

/** what -> (interaction, arg) => Promise<string> */
const ACTIONS = {
    pet: async (interaction) => (await import('../../commands/economy/economy-pet-handler.js')).releasePet(interaction),
    character: async (interaction, id) => (await import('../../commands/games/rpg/handlers/character.js')).deleteForSure(interaction, id),
    campaign: async (interaction, id) => (await import('../../commands/games/rpg/handlers/index.js')).endCampaignForSure(interaction, id),
    pokemon: async (interaction, id) => (await import('../../commands/games/pokemon.js')).releaseForSure(interaction, id),
    tree: async (interaction) => (await import('../../commands/games/tree.js')).chopForSure(interaction),
};

export async function askFirst(interaction, what, question, { yes = 'Delete', arg = '' } = {}) {
    if (!ACTIONS[what]) throw new Error(`askFirst: nothing to do for "${what}"`);
    const id = (answer) => `sure:${answer}:${what}:${interaction.user.id}:${Math.floor(Date.now() / 1000)}:${arg}`;
    const payload = {
        content: question,
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(id('yes')).setLabel(yes).setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(id('no')).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
        )],
        allowedMentions: { parse: [] },
    };
    return interaction.deferred || interaction.replied ? interaction.editReply(payload) : interaction.reply({ ...payload, ...EPHEMERAL });
}

export async function handleAreYouSure(interaction) {
    const [, answer, what, userId, askedAt, ...arg] = interaction.customId.split(':');
    if (interaction.user.id !== userId) return interaction.reply({ content: 'This question was for somebody else.', ...EPHEMERAL });
    const close = (content) => interaction.update({ content, embeds: [], components: [], allowedMentions: { parse: [] } });
    if (answer !== 'yes') return close('Cancelled. Nothing was changed.');
    if (!ACTIONS[what] || Date.now() / 1000 - Number(askedAt) > MINUTES * 60) return close('This question has expired. Send the command again.');
    try {
        return await close(await ACTIONS[what](interaction, arg.join(':')));
    } catch (error) {
        logger.error(`[AreYouSure] ${what} failed: ${error.message}`, { guildId: interaction.guildId, stack: error.stack });
        return interaction.reply({ content: 'That did not work. Nothing was changed. Try again in a moment.', ...EPHEMERAL }).catch(() => {});
    }
}

export default { askFirst, handleAreYouSure };
