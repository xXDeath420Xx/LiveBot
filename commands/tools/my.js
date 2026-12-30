/*
 * /my: a person's own tools, for whoever added CertiFried to their Discord account (core/personal-install.js). In any server,
 * in private chats and in the bot's own messages; only they see the answers. No server has this command: there it is
 * /timezone, /weather, /tools translate and /notes remind.
 * The Your tools page (/settings/tools) sets the same time zone, language and reminders.
 */
import { ApplicationIntegrationType, InteractionContextType, MessageFlags, SlashCommandBuilder } from 'discord.js';
import { handleMyLanguage } from './tools-translate-prefs-handler.js';
import { defaultDeps, languageFor, LANGUAGE_HINT, respond } from '../context/translate-message.js';
import { currentEmbed } from '../info/weather.js';
import { forecastEmbed } from '../info/weather/air.js';
import { buildReply } from '../../core/translate/target.js';
import { LANGS, LANGUAGE_META, parseLanguageInput } from '../../core/translate/langs.js';
import { formatIn, getUserSettings, parseWhen, resolveZone, searchZones, setUserPrefs, setUserZone } from '../../core/timezone-manager.js';
import { remindersOf, removeReminder } from '../../core/reminder-manager.js';
import { addReminder, problemText, reminderLine, REMINDER_MAX, TOOLS_PAGE } from '../../core/personal-tools.js';
import { themeColor } from '../../core/guild-theme.js';

const EPHEMERAL = { flags: MessageFlags.Ephemeral };
const say = (content) => ({ content, ...EPHEMERAL, allowedMentions: { parse: [] } });
const unix = (date) => Math.floor(new Date(date).getTime() / 1000);
const NO_ZONE = 'I do not know your time zone yet. Set it with `/my zone`, for example `/my zone zone:Berlin`.';
const SHOWN = 15;

const zone = (o, name, description, required = false) => o.setName(name).setDescription(description).setRequired(required).setAutocomplete(true).setMaxLength(64);

export default {
    category: 'tools',
    cooldown: 1,
    data: new SlashCommandBuilder()
        .setName('my')
        .setDescription('Your own tools in any server and in private chats. Only you see the answers')
        .setIntegrationTypes(ApplicationIntegrationType.UserInstall)
        .setContexts(InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel)
        .addSubcommand(s => s.setName('translate').setDescription('Translate a text')
            .addStringOption(o => o.setName('text').setDescription('What to translate').setRequired(true))
            .addStringOption(o => o.setName('to').setDescription('Into which language. Yours if you leave it out').setAutocomplete(true).setMaxLength(40)))
        .addSubcommand(s => s.setName('language').setDescription('Choose the language you read translations in')
            .addStringOption(o => o.setName('language').setDescription('Its name, or "auto" for your Discord language').setRequired(true).setAutocomplete(true).setMaxLength(40)))
        .addSubcommand(s => s.setName('time').setDescription('What time it is for you, or somewhere else')
            .addStringOption(o => zone(o, 'zone', 'A city or time zone, such as Tokyo or PST')))
        .addSubcommand(s => s.setName('convert').setDescription('Turn a time in one place into the time in another')
            .addStringOption(o => o.setName('time').setDescription('The time, such as 8pm or friday 18:30').setRequired(true).setMaxLength(100))
            .addStringOption(o => zone(o, 'from', 'Where that is the time. Your own zone if you leave it out'))
            .addStringOption(o => zone(o, 'to', 'Where you want to know it. Your own zone if you leave it out')))
        .addSubcommand(s => s.setName('zone').setDescription('Set your time zone')
            .addStringOption(o => zone(o, 'zone', 'A city or time zone, such as Berlin or America/New_York', true))
            .addStringOption(o => o.setName('clock').setDescription('How times are written for you')
                .addChoices({ name: '8:00 PM', value: '12' }, { name: '20:00', value: '24' })))
        .addSubcommand(s => s.setName('weather').setDescription('The weather now, or for the next seven days')
            .addStringOption(o => o.setName('place').setDescription('A city or US ZIP code').setMaxLength(100))
            .addBooleanOption(o => o.setName('week').setDescription('Show the next seven days')))
        .addSubcommand(s => s.setName('remind').setDescription('Get a private message at a time you choose')
            .addStringOption(o => o.setName('when').setDescription('Such as 2h, tomorrow 8pm or friday 18:30').setRequired(true).setMaxLength(100))
            .addStringOption(o => o.setName('about').setDescription('What to remind you of').setRequired(true).setMaxLength(REMINDER_MAX))
            .addStringOption(o => o.setName('repeat').setDescription('Send it again and again until you delete it')
                .addChoices({ name: 'Every day', value: 'day' }, { name: 'Every week', value: 'week' })))
        .addSubcommand(s => s.setName('reminders').setDescription('See your reminders, or delete one')
            .addStringOption(o => o.setName('delete').setDescription('The reminder to delete').setAutocomplete(true)))
        .addSubcommand(s => s.setName('data').setDescription('What CertiFried keeps for these tools, and how to delete it')),

    async autocomplete(interaction) {
        const { name, value } = interaction.options.getFocused(true);
        const q = String(value || '').trim();
        const sub = interaction.options.getSubcommand();
        let choices;
        if (name === 'delete') {
            choices = (await remindersOf(interaction.user.id))
                .map((r) => ({ name: `${formatIn(r.remind_at, 'Etc/UTC', '24')}: ${String(r.message).replace(/\s+/g, ' ')}`.slice(0, 100), value: String(r.id) }))
                .filter((c) => c.name.toLowerCase().includes(q.toLowerCase()));
        } else if (name === 'language' || sub === 'translate') {
            const hit = (l) => [l, LANGUAGE_META[l].label, LANGUAGE_META[l].name].some((w) => w.toLowerCase().includes(q.toLowerCase()));
            choices = LANGS.filter(hit).map((l) => ({ name: `${LANGUAGE_META[l].label} (${LANGUAGE_META[l].name})`, value: l }));
            if (name === 'language' && 'your discord language'.includes(q.toLowerCase())) choices.unshift({ name: 'Your Discord language', value: 'auto' });
        } else choices = searchZones(q).map((z) => ({ name: z, value: z }));
        await interaction.respond(choices.slice(0, 25)).catch(() => { /* typed on meanwhile */ });
    },

    async execute(interaction, deps = defaultDeps) {
        const run = { translate, language, time, convert, zone: setZone, weather, remind, reminders, data }[interaction.options.getSubcommand()];
        return run(interaction, deps);
    },
};

const text = (interaction, name) => interaction.options.getString(name);
const unknownZone = (raw) => {
    const near = searchZones(raw, 5);
    return say(`I do not know the time zone "${raw}".${near.length ? ` Did you mean ${near.map((z) => `\`${z}\``).join(', ')}?` : ' Pick one from the list while you type.'}`);
};

async function translate(interaction, deps) {
    const asked = text(interaction, 'to');
    const to = asked ? parseLanguageInput(asked) : null;
    if (asked && !to) return interaction.reply(say('I do not know that language. Pick one from the list while you type.'));
    return respond(interaction, deps, async () => buildReply({
        text: text(interaction, 'text'), languages: [], hint: LANGUAGE_HINT, translate: deps.translate,
        to: to && to !== 'auto' ? to : await languageFor({ userId: interaction.user.id, locale: interaction.locale }, deps),
    }));
}

const language = (interaction, deps) => handleMyLanguage(interaction, deps);

async function time(interaction) {
    const own = await getUserSettings(interaction.user.id);
    const raw = text(interaction, 'zone');
    const show = (z) => formatIn(new Date(), z, own?.time_format);
    if (!raw) return interaction.reply(say(own ? `It is **${show(own.time_zone)}** for you.` : NO_ZONE));
    const there = resolveZone(raw);
    if (!there) return interaction.reply(unknownZone(raw));
    return interaction.reply(say(`It is **${show(there)}** in ${there}.${own && own.time_zone !== there ? ` For you it is ${show(own.time_zone)}.` : ''}`));
}

async function convert(interaction) {
    const own = await getUserSettings(interaction.user.id);
    const [from, to] = ['from', 'to'].map((n) => { const raw = text(interaction, n); return raw ? { raw, zone: resolveZone(raw) } : { zone: own?.time_zone ?? null }; });
    for (const z of [from, to]) if (!z.zone) return interaction.reply(z.raw ? unknownZone(z.raw) : say(NO_ZONE));
    if (from.zone === to.zone) return interaction.reply(say(`Both are the time in ${from.zone}. Choose another place with \`from\` or \`to\`.`));
    const { at, problem } = parseWhen(text(interaction, 'time'), { zone: from.zone });
    if (problem) return interaction.reply(say(problemText(problem)));
    const show = (z) => formatIn(at, z, own?.time_format);
    return interaction.reply(say(`${show(from.zone)} in ${from.zone} is **${show(to.zone)}** in ${to.zone} (<t:${unix(at)}:R>).`));
}

async function setZone(interaction) {
    const raw = text(interaction, 'zone');
    const chosen = resolveZone(raw);
    if (!chosen) return interaction.reply(unknownZone(raw));
    await setUserZone(interaction.user.id, chosen);
    const clock = text(interaction, 'clock');
    if (clock) await setUserPrefs(interaction.user.id, { timeFormat: clock });
    const own = await getUserSettings(interaction.user.id);
    return interaction.reply(say(`Your time zone is **${chosen}**, where it is ${formatIn(new Date(), chosen, own?.time_format)}.`));
}

async function weather(interaction) {
    const manager = interaction.client.weatherManager;
    if (!manager) return interaction.reply(say('The weather is not available right now. Try again in a minute.'));
    let place = text(interaction, 'place');
    if (!place) {   // the place they already saved for weather alerts
        const saved = await manager.getUserLocation(interaction.user.id);
        if (saved?.city_name) place = [saved.city_name, saved.state].filter(Boolean).join(', ');
    }
    if (!place) return interaction.reply(say('Which place? For example `/my weather place:Berlin`.'));
    await interaction.deferReply(EPHEMERAL);
    let card = null;
    try {
        // The seven days come from a service that finds cities by name only, without the state.
        card = interaction.options.getBoolean('week') ? await forecastEmbed(place.split(',')[0], themeColor(null))
            : currentEmbed(await manager.getCurrentWeather(place), themeColor(null));
    } catch { /* not found, or the service is down */ }
    return interaction.editReply(card ? { embeds: [card] } : { content: 'I could not get the weather for that place. Check its name, or try again in a minute.' });
}

async function remind(interaction) {
    await interaction.deferReply(EPHEMERAL);
    const repeat = text(interaction, 'repeat');
    const r = await addReminder({
        user: interaction.user, when: text(interaction, 'when'), about: text(interaction, 'about'), repeat,
        inMessages: interaction.context === InteractionContextType.BotDM,
    });
    return interaction.editReply({ content: r.ok
        ? `I will remind you by private message on <t:${unix(r.at)}:F> (<t:${unix(r.at)}:R>)${repeat ? `, then every ${repeat}` : ''}. See or delete it with \`/my reminders\`.`
        : problemText(r.problem) });
}

async function reminders(interaction) {
    const chosen = text(interaction, 'delete');
    if (chosen) {
        const gone = /^\d{1,10}$/.test(chosen) && await removeReminder(Number(chosen), interaction.user.id);
        return interaction.reply(say(gone ? 'That reminder is deleted.' : 'I did not find that reminder. Pick one from the list while you type.'));
    }
    const all = await remindersOf(interaction.user.id);
    if (!all.length) return interaction.reply(say('You have no reminders. Set one with `/my remind`.'));
    const rest = all.length - SHOWN;
    return interaction.reply(say(`**Your reminders**\n${all.slice(0, SHOWN).map((r) => `- ${reminderLine(r, { max: 60 })}`).join('\n')}\n`
        + `${rest > 0 ? `And ${rest} more on <${TOOLS_PAGE}>. ` : ''}Delete one with \`/my reminders delete\`.`));
}

const data = (interaction) => interaction.reply(say('**What CertiFried keeps for these tools**\n'
    + '- Your time zone and how you write times, until you delete them\n- The language you read translations in, until you change it\n- Your reminders, until they are sent or you delete them\n'
    + '- That you used a command and when, for 400 days, without where\n\n'
    + 'Not kept: what you translate, the places you ask the weather for, and the servers and chats you use this in.\n'
    + `Change it all on <${TOOLS_PAGE}>. Download or delete everything on <${TOOLS_PAGE.replace('/settings/tools', '/privacy/me')}>.`));
