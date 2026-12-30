/*
 * /words: the words a member follows in this server (core/word-alerts.js). Registered as /settings words, and as /words in the
 * servers whose staff switched word alerts on (core/guild-shortcuts.js). Only the member sees the answers and their list.
 */
import { EmbedBuilder, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { followWord, isOnIn, problemText, unfollow, wordsFollowed } from '../../core/word-alerts.js';
import { WORD_MAX, wordKey } from '../../core/word-alerts-logic.js';
import { themeColor } from '../../core/guild-theme.js';
import { TOOLS_PAGE } from '../../core/personal-tools.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const say = (content) => ({ content, ...EPHEMERAL, allowedMentions: { parse: [] } });

export default {
    category: 'community',
    data: new SlashCommandBuilder()
        .setName('words')
        .setDescription('Get a private message when somebody writes a word you follow')
        .setDMPermission(false)
        .addSubcommand(s => s.setName('add').setDescription('Follow a word in this server')
            .addStringOption(o => o.setName('word').setDescription('The word or words, such as pizza or movie night').setRequired(true).setMaxLength(WORD_MAX)))
        .addSubcommand(s => s.setName('remove').setDescription('Stop following a word')
            .addStringOption(o => o.setName('word').setDescription('The word to remove').setRequired(true).setMaxLength(WORD_MAX).setAutocomplete(true)))
        .addSubcommand(s => s.setName('list').setDescription('See the words you follow in this server'))
        .addSubcommand(s => s.setName('clear').setDescription('Stop following every word in this server')),

    async autocomplete(interaction) {
        const q = wordKey(interaction.options.getFocused());
        const rows = await wordsFollowed(interaction.user.id, interaction.guildId);
        await interaction.respond(rows.filter((r) => r.word.includes(q)).slice(0, 25).map((r) => ({ name: r.word, value: r.word }))).catch(() => { /* typed on meanwhile */ });
    },

    async execute(interaction) {
        const { guild, user } = interaction;
        const sub = interaction.options.getSubcommand();
        if (sub === 'add') {
            await interaction.deferReply(EPHEMERAL);   // the first word sends a private message first
            const r = await followWord({ guild, user, text: interaction.options.getString('word') });
            return interaction.editReply({ content: r.ok
                ? `You follow **${r.word}** here now. When somebody writes it in a channel you can read, I send you a private message.` : problemText(r.problem) });
        }
        const mine = await wordsFollowed(user.id, guild.id);
        if (!mine.length) return interaction.reply(say(await isOnIn(guild.id) ? 'You follow no words here. Add one with `/words add`.' : problemText('off')));
        if (sub === 'list') {
            return interaction.reply({ ...EPHEMERAL, embeds: [new EmbedBuilder().setColor(themeColor(guild.id)).setTitle(`Words you follow in ${guild.name}`.slice(0, 256))
                .setDescription(mine.map((r) => r.word).join(', ')).setFooter({ text: `Only you see this list. Also on ${TOOLS_PAGE.replace('https://', '')}` })] });
        }
        if (sub === 'clear') {
            await unfollow(user.id, { guildId: guild.id });
            return interaction.reply(say('You follow no words here any more.'));
        }
        const word = wordKey(interaction.options.getString('word'));
        const [gone] = await unfollow(user.id, { guildId: guild.id, ids: mine.filter((r) => r.word === word).map((r) => Number(r.id)) });
        return interaction.reply(say(gone ? `You no longer follow **${gone.word}** here.` : 'You do not follow that word here. See your words with `/words list`.'));
    },
};
