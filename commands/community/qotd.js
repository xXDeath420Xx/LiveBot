import { SlashCommandBuilder, EmbedBuilder, PermissionFlagsBits, ChannelType } from 'discord.js';
import pool from '../../utils/db.js';
import { themeColor } from '../../core/guild-theme.js';
import { channelRow, channelsOf, createChannel, listOf, newChannelDefaults, qotdEnabledFor, restartSchedules, updateChannel } from '../../core/qotd-channels.js';
import { MOST_CHARS, addCards, cardOf, cardsOf, createDeck, decksFor, deckOf, deleteCard, deleteDeck, shuffleDeck, updateCard } from '../../core/qotd-decks.js';
import { lacksThere, postNow, questionsLeft, refuseAsking, refuseWords, upcoming } from '../../core/qotd-poster.js';
import { nextPostAt, scheduleText, whenText, zoneName } from '../../core/qotd-schedule.js';
import { libraryCoverage, libraryThemes } from '../../core/qotd-selector.js';

/*
 * Question of the Day from Discord. What is allowed and saved is in core/qotd-channels.js and core/qotd-decks.js, what is posted in
 * core/qotd-poster.js; the dashboard page (?page=qotd) uses the same.
 *
 * `channel` may be left out wherever a channel is needed that is set up already: then it is the channel the command is used in, or the only
 * one there is. Discord fills a required channel option with the first channel of the server, which is hardly ever the right one.
 */

/** Shared options. Short descriptions: /qotd sits near Discord's per-command size limit. */
const daysOption = (o) => o.setName('days').setDescription('Weekly: days to post, e.g. monday or mon,thu').setMaxLength(80).setRequired(false);
const timezoneOption = (o) => o.setName('timezone').setDescription('Timezone, e.g. America/Los_Angeles').setAutocomplete(true).setRequired(false);
const intervalOption = (o) => o.setName('interval').setDescription('Custom interval in hours (for custom type)').setMinValue(1).setMaxValue(168).setRequired(false);
const channelOption = (o) => o.setName('channel').setDescription('QOTD channel (left out: this one, or the only one)').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(false);
const deckOption = (o) => o.setName('deck_id').setDescription('The deck').setMinValue(1).setAutocomplete(true).setRequired(true);
const SCHEDULES = [{ name: 'Daily', value: 'daily' }, { name: 'Weekly', value: 'weekly' }, { name: 'Custom Interval', value: 'custom' }];

export default {
    category: 'community',
    data: new SlashCommandBuilder()
        .setName('qotd')
        .setDescription('Question of the Day system - automated content posting')
        .addSubcommandGroup(group =>
            group
                .setName('setup')
                .setDescription('Configure QOTD for a channel')
                .addSubcommand(sub =>
                    sub
                        .setName('channel')
                        .setDescription('Set up QOTD in a channel')
                        .addChannelOption(option =>
                            option
                                .setName('channel')
                                .setDescription('Channel to post QOTD in')
                                .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
                                .setRequired(true)
                        )
                        .addStringOption(option => option.setName('schedule').setDescription('Posting schedule').setRequired(true).addChoices(...SCHEDULES))
                        .addStringOption(option => option.setName('time').setDescription('Time to post (HH:MM format, e.g., 09:00)').setRequired(false))
                        .addStringOption(daysOption)
                        .addStringOption(timezoneOption)
                        .addIntegerOption(intervalOption)
                )
                .addSubcommand(sub =>
                    sub
                        .setName('schedule')
                        .setDescription('Configure posting schedule')
                        .addStringOption(option => option.setName('type').setDescription('Schedule type').setRequired(true).addChoices(...SCHEDULES))
                        .addChannelOption(channelOption)
                        .addIntegerOption(intervalOption)
                        .addStringOption(daysOption)
                        .addStringOption(o => o.setName('time').setDescription('Time to post, HH:MM').setRequired(false))
                        .addStringOption(timezoneOption)
                )
                .addSubcommand(sub =>
                    sub
                        .setName('appearance')
                        .setDescription('Customize QOTD appearance')
                        .addChannelOption(channelOption)
                        .addStringOption(option => option.setName('title').setDescription('Embed title').setMaxLength(255).setRequired(false))
                        .addStringOption(option => option.setName('color').setDescription('Embed color (hex code, e.g., #5865F2)').setRequired(false))
                        .addBooleanOption(option => option.setName('thread').setDescription('Create a thread for each post').setRequired(false))
                        .addBooleanOption(option => option.setName('pin').setDescription('Pin the message').setRequired(false))
                )
        )
        .addSubcommandGroup(group =>
            group
                .setName('deck')
                .setDescription('Manage card decks')
                .addSubcommand(sub =>
                    sub
                        .setName('create')
                        .setDescription('Create a new deck')
                        .addStringOption(option => option.setName('name').setDescription('Deck name').setMaxLength(100).setRequired(true))
                        .addStringOption(option =>
                            option
                                .setName('type')
                                .setDescription('Deck type')
                                .setRequired(true)
                                .addChoices(
                                    { name: 'Questions', value: 'question' },
                                    { name: 'Facts', value: 'fact' },
                                    { name: 'Quotes', value: 'quote' },
                                    { name: 'Polls', value: 'poll' },
                                    { name: 'Mixed', value: 'mixed' }
                                )
                        )
                        .addStringOption(option => option.setName('description').setDescription('Deck description').setMaxLength(500).setRequired(false))
                )
                .addSubcommand(sub =>
                    sub
                        .setName('list')
                        .setDescription('List available decks')
                        .addBooleanOption(option => option.setName('community').setDescription('Show community decks').setRequired(false))
                )
                .addSubcommand(sub => sub.setName('select').setDescription('Select active deck for a channel').addIntegerOption(deckOption).addChannelOption(channelOption))
                .addSubcommand(sub => sub.setName('shuffle').setDescription('Shuffle cards in a deck').addIntegerOption(deckOption))
                .addSubcommand(sub => sub.setName('delete').setDescription('Delete a deck').addIntegerOption(deckOption))
        )
        .addSubcommandGroup(group =>
            group
                .setName('card')
                .setDescription('Manage cards')
                .addSubcommand(sub =>
                    sub
                        .setName('add')
                        .setDescription('Add a card to a deck')
                        .addIntegerOption(deckOption)
                        .addStringOption(option => option.setName('content').setDescription('Card content').setMaxLength(MOST_CHARS).setRequired(true))
                        .addStringOption(option => option.setName('image_url').setDescription('Optional image URL').setRequired(false))
                )
                .addSubcommand(sub =>
                    sub
                        .setName('edit')
                        .setDescription('Edit a card')
                        .addIntegerOption(option => option.setName('card_id').setDescription('Card ID to edit').setMinValue(1).setRequired(true))
                        .addStringOption(option => option.setName('content').setDescription('New content').setMaxLength(MOST_CHARS).setRequired(true))
                )
                .addSubcommand(sub =>
                    sub
                        .setName('delete')
                        .setDescription('Delete a card')
                        .addIntegerOption(option => option.setName('card_id').setDescription('Card ID to delete').setMinValue(1).setRequired(true))
                )
                .addSubcommand(sub =>
                    sub
                        .setName('view')
                        .setDescription('View cards in a deck')
                        .addIntegerOption(deckOption)
                        .addIntegerOption(option => option.setName('page').setDescription('Page number').setMinValue(1).setRequired(false))
                )
        )
        .addSubcommandGroup(group =>
            group
                .setName('library')
                .setDescription('The shared question library and its no-repeat rules')
                .addSubcommand(sub =>
                    sub
                        .setName('stats')
                        .setDescription('How much of the library this server has used, and how much runway is left')
                )
                .addSubcommand(sub =>
                    sub
                        .setName('preview')
                        .setDescription('Show the next few questions this channel would post')
                        .addChannelOption(channelOption)
                        .addIntegerOption(option =>
                            option
                                .setName('days')
                                .setDescription('How many days ahead to preview (default 7)')
                                .setMinValue(1)
                                .setMaxValue(30)
                                .setRequired(false)
                        )
                )
                .addSubcommand(sub =>
                    sub
                        .setName('source')
                        .setDescription('Choose where this channel takes questions from')
                        .addStringOption(option =>
                            option
                                .setName('mode')
                                .setDescription('Where questions come from')
                                .setRequired(true)
                                .addChoices(
                                    { name: 'Shared library (recommended)', value: 'library' },
                                    { name: 'This server\'s deck only', value: 'deck' },
                                    { name: 'Deck first, then library', value: 'mixed' }
                                )
                        )
                        .addChannelOption(channelOption)
                        .addIntegerOption(option =>
                            option
                                .setName('window')
                                .setDescription('Days before a question may repeat here (default 90)')
                                .setMinValue(7)
                                .setMaxValue(730)
                                .setRequired(false)
                        )
                )
                .addSubcommand(sub =>
                    sub
                        .setName('themes')
                        .setDescription('List every theme, or mute ones this server does not want')
                        .addChannelOption(channelOption)
                        .addStringOption(option =>
                            option
                                .setName('mute')
                                .setDescription('Comma-separated themes to never post here. Use "none" to clear.')
                                .setRequired(false)
                        )
                )
        )
        .addSubcommand(sub =>
            sub
                .setName('suggest')
                .setDescription('Suggest a card for the server')
                .addStringOption(option => option.setName('content').setDescription('Your suggestion').setMaxLength(MOST_CHARS).setRequired(true))
                .addStringOption(option =>
                    option
                        .setName('type')
                        .setDescription('Suggestion type')
                        .setRequired(false)
                        .addChoices(
                            { name: 'Question', value: 'question' },
                            { name: 'Fact', value: 'fact' },
                            { name: 'Quote', value: 'quote' },
                            { name: 'Other', value: 'other' }
                        )
                )
        )
        .addSubcommand(sub => sub.setName('post').setDescription('Manually post the next card').addChannelOption(channelOption))
        .addSubcommand(sub => sub.setName('view').setDescription('View QOTD configuration').addChannelOption(channelOption)),
        // No default member permission: Discord hid all of /qotd from members, /qotd suggest included (H-807).
        // execute() requires Manage Server for everything except suggest.

    async autocomplete(interaction) {
        const focused = interaction.options.getFocused(true);
        const typed = String(focused.value || '').toLowerCase();
        if (focused.name === 'deck_id') {
            const usable = ['select', 'view'].includes(interaction.options.getSubcommand());   // a shared deck can be used and read, not changed
            const decks = (await decksFor(interaction.guildId)).filter((d) => usable || !d.community);
            return interaction.respond(decks.filter((d) => `${d.deck_id} ${d.deck_name}`.toLowerCase().includes(typed)).slice(0, 25)
                .map((d) => ({ name: `${d.deck_name} (${questions(d.card_count)}${d.community ? ', shared' : ''})`.slice(0, 100), value: d.deck_id })));
        }
        if (focused.name !== 'timezone') return interaction.respond([]);
        const q = typed.replace(/\s+/g, '_');
        let zones = [];
        try { zones = Intl.supportedValuesOf('timeZone'); } catch { zones = ['UTC']; }
        if (!zones.includes('UTC')) zones.unshift('UTC');
        const hits = zones.filter((z) => z.toLowerCase().includes(q)).slice(0, 25);
        return interaction.respond(hits.map((z) => ({ name: z.replace(/_/g, ' '), value: z })));
    },

    async execute(interaction) {
        const group = interaction.options.getSubcommandGroup();
        const sub = interaction.options.getSubcommand();
        const isSuggest = !group && sub === 'suggest';
        if (!isSuggest && !interaction.member?.permissions?.has(PermissionFlagsBits.ManageGuild)) {
            return interaction.reply({ content: 'You need the Manage Server permission for that. Members can use `/qotd suggest`.', ephemeral: true });
        }
        const quiet = isSuggest || (!group && sub === 'post');   // the question itself is what the channel should see
        await interaction.deferReply(quiet ? { ephemeral: true } : undefined);
        return HANDLERS[group ? `${group} ${sub}` : sub](interaction);
    }
};

const questions = (n) => `${Number(n).toLocaleString('en-US')} ${Number(n) === 1 ? 'question' : 'questions'}`;

/** The answer: a title, a text, and fields. tone: success, danger, warning or primary. */
function answer(interaction, tone, title, text, fields = []) {
    return interaction.editReply({ embeds: [new EmbedBuilder().setColor(themeColor(interaction.guildId, tone)).setTitle(title).setDescription(text.slice(0, 4096)).addFields(fields)], allowedMentions: { parse: [] } });
}
const refused = (interaction, text) => answer(interaction, 'danger', 'That did not work', text);

/**
 * The channel a command is about: the one that was named, the one it is used in (or in a thread of it), or the only one that is set up.
 * Null after saying which channels there are.
 */
async function channelFor(interaction) {
    const rows = await channelsOf(interaction.guildId);
    const named = interaction.options.getChannel('channel');
    const here = [interaction.channelId, interaction.channel?.parentId];
    const row = named ? rows.find((r) => r.channel_id === named.id) : rows.find((r) => here.includes(r.channel_id)) ?? (rows.length === 1 ? rows[0] : null);
    if (row) return row;
    const list = rows.map((r) => `<#${r.channel_id}>`).join(', ');
    await answer(interaction, 'warning', 'Which channel?', !rows.length
        ? 'No channel asks questions here yet. Add one with `/qotd setup channel`, or on the Question of the Day page of the dashboard.'
        : named ? `${named} is not set up for questions. ${rows.length === 1 ? `${list} is.` : `These are: ${list}.`}`
            : `Several channels ask questions here: ${list}. Name one with \`channel:\`.`);
    return null;
}

/** "Every day at 09:00 (Europe/Berlin). The next question comes tomorrow, 09:00." */
async function timing(interaction, row) {
    const when = `${scheduleText(row)}${row.schedule_type === 'custom' ? '' : ` (${zoneName(row.timezone)})`}.`;
    if (!Number(row.enabled)) return `${when} It is paused at the moment.`;
    if (!(await qotdEnabledFor(interaction.guildId))) return `${when} Nothing is posted yet, because Question of the Day is switched off for this server on the dashboard.`;
    const next = nextPostAt(row);
    return next ? `${when} The next question comes ${whenText(next, row.timezone)}.` : when;
}

/** Where a channel's questions come from, in words. */
async function sourceText(row) {
    const deck = row.active_deck_id ? await deckOf(row.guild_id, row.active_deck_id) : null;
    const left = await questionsLeft(row);
    const cards = deck ? `the deck **${deck.deck_name}** (${left.deck?.left ?? 0} of ${left.deck?.of ?? 0} left)` : 'a deck, but none is chosen: use `/qotd deck select`';
    if (row.source_mode === 'deck') return `From ${cards}.`;
    const library = `the library (${questions(left.library.left)} left before one can come again)`;
    return row.source_mode === 'mixed' ? `First from ${cards}, then from ${library}.` : `From ${library}.`;
}

/** What holds for a channel now: when, from where, and what the bot lacks there. */
async function facts(interaction, row, channel = interaction.guild.channels?.cache.get(row.channel_id)) {
    const lacks = channel ? lacksThere(interaction.guild, row, channel) : { post: null, rest: [] };
    return [`<#${row.channel_id}>: ${await timing(interaction, row)}`, await sourceText(row), lacks.post, ...lacks.rest];
}

/** Save a change to a channel and say what holds now. */
async function change(interaction, row, patch, title) {
    const r = await updateChannel(interaction.guildId, row.channel_id, patch);
    return r.ok ? answer(interaction, 'success', title, (await facts(interaction, r.row)).filter(Boolean).join('\n')) : refused(interaction, r.error);
}

/** The schedule options that were given, as columns. */
function scheduleOf({ options }, type) {
    const patch = { schedule_type: type };
    for (const [name, key] of [['time', 'schedule_time'], ['days', 'schedule_days'], ['timezone', 'timezone']]) if (options.getString(name)) patch[key] = options.getString(name);
    if (options.getInteger('interval')) patch.custom_interval_minutes = options.getInteger('interval') * 60;   // hours to minutes
    return patch;
}

const HANDLERS = {
    async 'setup channel'(interaction) {
        const channel = interaction.options.getChannel('channel'), type = interaction.options.getString('schedule');
        const { guild, guildId, user } = interaction, known = await channelRow(guildId, channel.id);
        const why = await refuseAsking(guild, user.id, { channel: known ? null : guild.channels.cache.get(channel.id) ?? channel, roles: (known ?? await newChannelDefaults(guildId)).ping_role_ids });
        if (why) return refused(interaction, why);
        // New channels start from the server's own values on the dashboard; options given here win.
        const patch = scheduleOf(interaction, type);
        const r = await createChannel(interaction.guildId, channel.id, patch);
        if (!r.ok) return refused(interaction, `${r.error}${type === 'weekly' && !patch.schedule_days ? '\nAdd `days`, for example `days: monday`.' : type === 'custom' && !patch.custom_interval_minutes ? '\nAdd `interval`, in hours.' : ''}`);

        // The server-wide switch (dashboard: Question of the Day) gates every channel; setting one up means "post".
        let switchedOn = false;
        if (!(await qotdEnabledFor(interaction.guildId))) {
            const { setConfig } = await import('../../core/feature-config.js');
            switchedOn = await setConfig('qotd', interaction.guildId, { enabled: 1 }, interaction.user.id).then(() => true, () => false);
            if (switchedOn) await restartSchedules(interaction.guildId);
        }
        return answer(interaction, 'success', r.created ? 'Question of the Day is set up' : 'This channel was set up already and is changed now',
            [...await facts(interaction, r.row, channel), switchedOn ? 'Question of the Day was switched off for this server, so it has been switched on.' : null].filter(Boolean).join('\n'));
    },

    async 'setup schedule'(interaction) {
        const row = await channelFor(interaction);
        return row && change(interaction, row, scheduleOf(interaction, interaction.options.getString('type')), 'Schedule changed');
    },

    async 'setup appearance'(interaction) {
        const { options } = interaction;
        const row = await channelFor(interaction);
        if (!row) return null;
        const patch = Object.fromEntries(Object.entries({
            embed_title: options.getString('title'), embed_color: options.getString('color'), thread_enabled: options.getBoolean('thread'), pin_message: options.getBoolean('pin'),
        }).filter(([, v]) => v !== null));
        if (!Object.keys(patch).length) return answer(interaction, 'warning', 'Nothing to change', 'Name at least one of `title`, `color`, `thread` and `pin`.');
        return change(interaction, row, patch, 'Appearance changed');
    },

    async 'deck create'(interaction) {
        const { options } = interaction;
        const r = await createDeck(interaction.guildId, { name: options.getString('name'), description: options.getString('description'), type: options.getString('type') }, interaction.user.id);
        return r.ok ? answer(interaction, 'success', 'Deck made', `**${r.deck.deck_name}** has the number ${r.deck.deck_id}. Add questions with \`/qotd card add\`, or many at once on the dashboard. \`/qotd deck select\` puts it to use.`)
            : refused(interaction, r.error);
    },

    async 'deck list'(interaction) {
        const community = interaction.options.getBoolean('community') ?? false;
        const decks = (await decksFor(interaction.guildId)).filter((d) => community || !d.community);
        if (!decks.length) return answer(interaction, 'warning', 'No deck yet', 'Make one with `/qotd deck create`, or see the shared ones with `community: True`.');
        return answer(interaction, 'primary', community ? 'Decks, with the shared ones' : 'Decks of this server',
            decks.map((d) => `**${d.deck_id}. ${d.deck_name}**${d.community ? ' (shared)' : ''}: ${questions(d.card_count)}${d.description ? `\n${d.description}` : ''}`).join('\n\n'));
    },

    async 'deck select'(interaction) {
        const row = await channelFor(interaction);
        // Somebody who picks a deck wants it asked; a channel that asks from its deck first and then from the library stays like that.
        return row && change(interaction, row, { active_deck_id: interaction.options.getInteger('deck_id'), source_mode: row.source_mode === 'mixed' ? 'mixed' : 'deck' }, 'Deck chosen');
    },

    async 'deck shuffle'(interaction) {
        const r = await shuffleDeck(interaction.guildId, interaction.options.getInteger('deck_id'));
        return r.ok ? answer(interaction, 'success', 'Deck shuffled', `The ${questions(r.cards)} of **${r.deck.deck_name}** are in a new order.`) : refused(interaction, r.error);
    },

    async 'deck delete'(interaction) {
        const r = await deleteDeck(interaction.guildId, interaction.options.getInteger('deck_id'));
        return r.ok ? answer(interaction, 'success', 'Deck deleted', `**${r.deck.deck_name}** and its questions are gone.${r.channels.length ? ` Questions in ${r.channels.map((id) => `<#${id}>`).join(', ')} come from the library now.` : ''}`)
            : refused(interaction, r.error);
    },

    async 'card add'(interaction) {
        const { options } = interaction;
        const why = await refuseWords(interaction.guild, interaction.guildId, interaction.user.id, { deckId: options.getInteger('deck_id') });
        if (why) return refused(interaction, why);
        const r = await addCards(interaction.guildId, options.getInteger('deck_id'), [{ content: options.getString('content'), imageUrl: options.getString('image_url') }], interaction.user.id);
        return r.ok ? answer(interaction, 'success', 'Question added', `It is number ${r.ids[0]} in **${r.deck.deck_name}**.\n\n${options.getString('content')}`) : refused(interaction, r.error);
    },

    async 'card edit'(interaction) {
        const card = await cardOf(interaction.guildId, interaction.options.getInteger('card_id'));
        const why = card && await refuseWords(interaction.guild, interaction.guildId, interaction.user.id, { deckId: card.deck_id });
        if (why) return refused(interaction, why);
        const r = await updateCard(interaction.guildId, interaction.options.getInteger('card_id'), { content: interaction.options.getString('content') });
        return r.ok ? answer(interaction, 'success', 'Question changed', r.card.content) : refused(interaction, r.error);
    },

    async 'card delete'(interaction) {
        const r = await deleteCard(interaction.guildId, interaction.options.getInteger('card_id'));
        return r.ok ? answer(interaction, 'success', 'Question deleted', `It is no longer in **${r.card.deck_name}**.`) : refused(interaction, r.error);
    },

    async 'card view'(interaction) {
        const PER_PAGE = 10;
        const deck = await deckOf(interaction.guildId, interaction.options.getInteger('deck_id'));
        if (!deck) return refused(interaction, 'That deck is not there, or belongs to another server.');
        const cards = await cardsOf(deck.deck_id), pages = Math.max(1, Math.ceil(cards.length / PER_PAGE));
        if (!cards.length) return answer(interaction, 'warning', deck.deck_name, 'This deck has no questions yet. Add some with `/qotd card add`.');
        const page = Math.min(pages, interaction.options.getInteger('page') || 1);
        const list = cards.slice((page - 1) * PER_PAGE, page * PER_PAGE).map((c) => `**${c.card_id}.** ${c.content.length > 100 ? `${c.content.slice(0, 100)}...` : c.content}`);
        return answer(interaction, 'primary', `${deck.deck_name}: ${questions(cards.length)}`, [...list, pages > 1 ? `Page ${page} of ${pages}` : null].filter(Boolean).join('\n\n'));
    },

    async suggest(interaction) {
        const content = interaction.options.getString('content');
        await pool.execute('INSERT INTO qotd_suggestions (guild_id, user_id, content, suggestion_type) VALUES (?, ?, ?, ?)',
            [interaction.guildId, interaction.user.id, content, interaction.options.getString('type') || 'question']);
        return answer(interaction, 'success', 'Suggestion sent', `The staff of this server will look at it.\n\n${content}`);
    },

    async post(interaction) {
        const row = await channelFor(interaction);
        if (!row) return null;
        const r = await postNow(interaction.guild, row, interaction.user.id);
        return r.ok ? answer(interaction, 'success', 'Question posted', `${r.say}\n\n${r.content}`) : refused(interaction, r.error);
    },

    async view(interaction) {
        const row = await channelFor(interaction);
        if (!row) return null;
        const pings = listOf(row.ping_role_ids);
        return answer(interaction, 'primary', 'Question of the Day', (await facts(interaction, row)).filter(Boolean).join('\n'), [
            { name: 'Title', value: row.embed_title || 'Question of the Day', inline: true },
            { name: 'Asked as', value: { poll: 'Polls', mixed: 'Questions and polls' }[row.post_format] ?? 'Questions', inline: true },
            { name: 'Last question', value: row.last_posted_at ? `<t:${Math.floor(new Date(row.last_posted_at).getTime() / 1000)}:R>` : 'Never', inline: true },
            { name: 'Thread', value: row.thread_enabled ? 'Yes' : 'No', inline: true },
            { name: 'Pinned', value: row.pin_message ? 'Yes' : 'No', inline: true },
            { name: 'Pings', value: pings.length ? pings.map((id) => `<@&${id}>`).join(' ') : 'Nobody', inline: true },
        ]);
    },

    // The shared library and its anti-repetition rules.
    async 'library stats'(interaction) {
        const [first] = await channelsOf(interaction.guildId);
        const [coverage, themes] = await Promise.all([libraryCoverage(first ?? { guild_id: interaction.guildId }), libraryThemes()]);
        return answer(interaction, 'primary', 'The question library',
            `${questions(coverage.different)} for this server${first ? ` (as <#${first.channel_id}> is set)` : ''}. ${questions(coverage.left)} not asked here in the last ${coverage.windowDays} days. Rewordings of one question count once.`,
            [{ name: 'Topics', value: themes.map((t) => `${t.theme} (${t.n})`).join(', ').slice(0, 1024) }]);
    },

    async 'library preview'(interaction) {
        const row = await channelFor(interaction);
        if (!row) return null;
        const plan = await upcoming({ ...row, enabled: 1 }, interaction.options.getInteger('days') || 7);
        if (!plan.length) return refused(interaction, 'There is no question to show. `/qotd view` tells how this channel is set up.');
        return answer(interaction, 'primary', 'What comes next', [`<#${row.channel_id}>. A question from the library changes when another server asks it first.`,
            ...plan.map(({ at, question }) => `**${whenText(at, row.timezone)}** ${question.content}`)].join('\n\n'));
    },

    async 'library source'(interaction) {
        const row = await channelFor(interaction);
        const mode = interaction.options.getString('mode'), window = interaction.options.getInteger('window');
        return row && change(interaction, row, { source_mode: mode, ...(window ? { repeat_window_days: window } : {}) }, 'Source of the questions changed');
    },

    async 'library themes'(interaction) {
        const mute = interaction.options.getString('mute'), themes = await libraryThemes();
        if (mute === null) return answer(interaction, 'primary', 'Topics of the library', `${themes.map((t) => `\`${t.theme}\`: ${questions(t.n)}`).join('\n')}\n\nLeave some out with \`mute:\`, for example \`mute: absurd, sports\`.`);
        const row = await channelFor(interaction);
        if (!row) return null;
        const wanted = mute.trim().toLowerCase() === 'none' ? [] : mute.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
        const unknown = wanted.filter((t) => !themes.some((x) => x.theme === t));
        if (unknown.length) return refused(interaction, `There is no topic called ${unknown.map((t) => `\`${t}\``).join(', ')}. The topics are: ${themes.map((t) => t.theme).join(', ')}.`);
        return change(interaction, row, { theme_blocklist: wanted }, wanted.length ? 'Topics left out' : 'All topics are in again');
    },
};
