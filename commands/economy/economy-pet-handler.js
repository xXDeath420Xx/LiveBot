import { EmbedBuilder } from 'discord.js';
import * as pets from '../../core/pets.js';
import { themeColor } from '../../core/guild-theme.js';
import { askFirst } from '../../interactions/buttons/are_you_sure.js';

export const PET_TYPES = ['dog', 'cat', 'dragon', 'fox', 'bird', 'bunny'];

const PET_EMOJIS = {
    dog: '\ud83d\udc15',
    cat: '\ud83d\udc31',
    dragon: '\ud83d\udc09',
    fox: '\ud83e\udd8a',
    bird: '\ud83d\udc26',
    bunny: '\ud83d\udc30'
};

const NO_PET = '\u274c You don\'t have a pet yet! Adopt one with `/economy pet adopt`';
const cleanName = (name) => String(name).replace(/\s+/g, ' ').trim().slice(0, 20);
const quiet = { allowedMentions: { parse: [] } };   // a pet's name is free text

export async function handleAdopt(interaction) {
    const petType = interaction.options.getString('type');
    const petName = cleanName(interaction.options.getString('name'));

    await interaction.deferReply();

    const pet = await pets.adopt(interaction.guild.id, interaction.user.id, { name: petName, type: petType });
    if (!pet) {
        const existing = await pets.getPet(interaction.guild.id, interaction.user.id);
        return interaction.editReply({
            content: `\u274c You already have a pet named **${existing?.pet_name}**! You can only have one pet per server.`, ...quiet
        });
    }

    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'success'))
        .setTitle('\ud83c\udf89 Pet Adopted!')
        .setDescription(`Congratulations! You've adopted **${petName}** the ${petType}!`)
        .addFields(
            { name: '\u2764\ufe0f Happiness', value: '100/100', inline: true },
            { name: '\ud83c\udf56 Hunger', value: '0/100', inline: true },
            { name: '\u26a1 Energy', value: '100/100', inline: true }
        )
        .setFooter({ text: 'Take good care of your pet!' });

    return interaction.editReply({ embeds: [embed] });
}

export async function handleView(interaction) {
    const pet = await pets.getPet(interaction.guild.id, interaction.user.id);
    if (!pet) return interaction.reply({ content: NO_PET, ephemeral: true });

    const stats = pets.petNow(pet);
    const embed = new EmbedBuilder()
        .setColor(themeColor(interaction.guildId, 'primary'))
        .setTitle(`${PET_EMOJIS[pet.pet_type] || '\ud83d\udc3e'} ${pet.pet_name}`)
        .setDescription(`Level ${pet.level} ${pet.pet_type}`)
        .addFields(
            { name: '\u2764\ufe0f Happiness', value: `${stats.happiness}/100`, inline: true },
            { name: '\ud83c\udf56 Hunger', value: `${stats.hunger}/100`, inline: true },
            { name: '\u26a1 Energy', value: `${stats.energy}/100`, inline: true },
            { name: '\u2b50 XP', value: `${pet.xp}/${pet.level * 100}`, inline: true },
            { name: '\ud83c\udfc6 Level', value: pet.level.toString(), inline: true }
        )
        .setFooter({ text: 'Use /economy pet feed, play, or sleep to care for your pet!' });

    return interaction.reply({ embeds: [embed] });
}

/** Feed, play and sleep: what the pet becomes, and the line that says so. */
async function lookAfter(interaction, act, said) {
    const r = await pets.care(interaction.guild.id, interaction.user.id, act);
    if (!r) return interaction.reply({ content: NO_PET, ephemeral: true });
    if (r.refuse) return interaction.reply({ content: `\u274c **${r.pet.pet_name}** ${r.refuse}`, ...quiet });
    return interaction.reply({ content: `${said(r)}${r.grew ? `\n**${r.pet.pet_name}** is level ${r.level} now.` : ''}`, ...quiet });
}

export const handleFeed = (interaction) => lookAfter(interaction,
    (is) => (is.hunger < 20 ? { refuse: 'isn\'t hungry right now!' } : { hunger: is.hunger - 40, energy: is.energy + 10, xp: 10 }),
    (r) => `\ud83c\udf56 You fed **${r.pet.pet_name}**! (+10 XP)\nHunger: ${r.hunger}/100 | Energy: ${r.energy}/100`);

export const handlePlay = (interaction) => lookAfter(interaction,
    (is) => (is.energy < 20 ? { refuse: 'is too tired to play! Let them sleep first.' } : { happiness: is.happiness + 30, energy: is.energy - 20, xp: 15 }),
    (r) => `\ud83c\udfbe You played with **${r.pet.pet_name}**! (+15 XP)\nHappiness: ${r.happiness}/100 | Energy: ${r.energy}/100`);

export const handleSleep = (interaction) => lookAfter(interaction,
    (is) => (is.energy > 80 ? { refuse: 'isn\'t sleepy yet!' } : { energy: 100, happiness: is.happiness + 10, xp: 5 }),
    (r) => `\ud83d\ude34 **${r.pet.pet_name}** took a nap! (+5 XP)\nEnergy: ${r.energy}/100 | Happiness: ${r.happiness}/100`);

export async function handleRename(interaction) {
    const name = cleanName(interaction.options.getString('name'));
    if (!name) return interaction.reply({ content: 'A pet needs a name of at least one letter.', ephemeral: true });
    const ok = await pets.rename(interaction.guild.id, interaction.user.id, name);
    return interaction.reply(ok ? { content: `Your pet is called **${name}** now.`, ...quiet } : { content: NO_PET, ephemeral: true });
}

export async function handleRelease(interaction) {
    const pet = await pets.getPet(interaction.guild.id, interaction.user.id);
    if (!pet) return interaction.reply({ content: NO_PET, ephemeral: true });
    return askFirst(interaction, 'pet', `Let **${pet.pet_name}** go? Its level ${pet.level} goes with it, and this cannot be undone. You can adopt another pet afterwards.`, { yes: 'Let go' });
}

/** After "Let go" (interactions/buttons/are_you_sure.js). */
export async function releasePet(interaction) {
    const pet = await pets.release(interaction.guildId, interaction.user.id);
    return pet ? `You let **${pet.pet_name}** go.` : 'You have no pet any more.';
}
