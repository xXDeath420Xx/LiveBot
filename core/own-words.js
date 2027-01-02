/*
 * What somebody types into a command or a form and the bot then shows to others passes the same word and link filters as a chat message of
 * that person in that channel: filtered words, invites, phishing links, the link policy. The same filters run, with a stand-in for the
 * message, so their exceptions, their log and what counts as a violation are the same too. A server without a filter notices nothing.
 *
 *   await wordsRefused(interaction)      a slash command or a form, before it runs: true when it was refused, and the person has been told
 *   await typedWordsRefused(message, path)  the same command typed in the chat, or through /run
 *
 * Which texts: SHOWN and FORMS below. All other free text is listed in tests/fixtures/own-words-alone.txt with the reason: reports,
 * tickets, appeals and notes to staff on purpose, because people quote there. tests/own-words.test.js fails for a new one in neither list.
 * An anonymous text (a confession) is refused without a card: the card would tell the moderators who wrote it.
 * Names and topics of voice rooms, and the name the voice says for somebody, ask blockedWordIn() themselves.
 */
import { Collection, PermissionFlagsBits } from 'discord.js';
import logger from '../utils/logger.js';
import { isWhitelisted } from '../utils/automod-whitelist.js';
import { isModerationExemptChannel } from './edited-message-checks.js';
import { checkMessage as checkWords } from './word-filter.js';
import { checkMessage as checkLinks } from './link-filter.js';
import { lookupListed } from './phishing-detection-manager.js';
import { isExempt, isPaused } from './protection-exempt.js';

/** command: the options whose text others get to see */
export const SHOWN = Object.freeze({
    'admin embed quick': 'title description footer image thumbnail', 'admin mod announce': 'message title',
    'alerts freegames subscribe': 'custom-message', 'alerts scheduled create': 'message embed-title embed-description', 'alerts scheduled edit': 'message',
    'arcade goals create': 'title description', 'arcade hangman guess': 'guess', 'arcade lfg create': 'game description time', 'arcade servers add': 'name',
    'cannabis prefs setmessage': 'message', 'cannabis thoughts add': 'thought', 'cat prism': 'name', 'cc add': 'name response', 'cc run': 'args',
    'digimon nickname': 'name', 'digimon tame': 'name', 'economy pet adopt': 'name', 'economy pet rename': 'name',
    'economy shop create': 'name description', 'economy shop edit': 'description', 'emoji add': 'name', 'emoji steal': 'name',
    'engage birthday setup': 'message', 'engage events add': 'title', 'engage events category': 'name',
    'engage suggest approve': 'response', 'engage suggest reject': 'reason', 'engage suggest submit': 'suggestion', 'engage suggest tags': 'name rename',
    'engage tags create': 'name content embed-title embed-description', 'engage tags edit': 'content embed-title embed-description',
    'engage trade create': 'you_offer they_offer description', 'engage trade review': 'comment', 'engage trade vouch': 'comment',
    'fun 8ball': 'question', 'fun creatememe': 'top_text bottom_text last_text', 'fun creative story': 'prompt',
    'fun icebreakers profile': 'interests bio', 'fun quotes save': 'name', 'fun random choice': 'options', 'fun random yes-no': 'question',
    'grow competition create': 'title description', 'grow competition enter': 'description', 'grow journal create': 'title strain breeder',
    'grow journal milestone': 'notes', 'grow mentor register': 'specialties', 'grow seedbank add': 'name website ships_to payment notes',
    'grow strain add': 'name breeder effects flavors thc notes', 'imagine generate': 'prompt', 'integrations twitch add': 'custom-message',
    'level setup': 'level_up_message', 'level xp-event start': 'name', 'loyalty config': 'name', 'loyalty reward-add': 'name description',
    'manage commands create': 'name response-or-role-id', 'manage commands edit': 'response-or-role-id', 'manage giveaway start': 'prize',
    'manage poll create': 'question options', 'manage roles add-role': 'label description', 'manage roles create-panel': 'name title description',
    'manage welcome set-goodbye': 'message', 'manage welcome set-welcome': 'message', 'music playlist create': 'name',
    'native-poll': 'question option1 option2 option3 option4 option5 option6 option7 option8 option9 option10',
    'notes sticky set': 'message', 'notes timecapsule create': 'message', 'owo pet-name': 'nickname', 'owo team create': 'name', 'owo team rename': 'name',
    'owo-profile about': 'text', 'owo-profile title': 'text', owoify: 'text', 'pokemon nickname': 'name',
    'proxy edit': 'text', 'proxy member add': 'name pronouns description', 'proxy member edit': 'name pronouns description display-name', 'proxy system': 'name tag',
    'qotd card add': 'content', 'qotd card edit': 'content', 'qotd deck create': 'name description', 'qotd setup appearance': 'title', 'qotd suggest': 'content',
    'rpg campaign create': 'name adventure', 'rpg character create': 'name species background backstory', 'rpg party create': 'name',
    'rpg play action': 'action', 'rpg play combat': 'target details', 'rpg play examine': 'target', 'rpg play explore': 'target', 'rpg play say': 'dialogue',
    'rpg play social': 'target message', 'schedule discord recurring-add': 'name location description', 'schedule event create': 'name description',
    'schedule list create': 'name', 'schedule run add': 'game category runners', 'schedule run edit': 'game category runners',
    'schedule signup create': 'title note', 'schedule signup edit': 'title note', 'schedule signup find-date': 'title note', 'shoutout add': 'message', 'showcase upload': 'title',
    'socials streamer setup': 'message', 'socials twitter add': 'custom_message', 'socials twitter edit': 'custom_message', 'soundboard upload': 'name',
    'steam night': 'when note', 'stream title': 'title', 'support ticket panel': 'title description', 'tools afk': 'message',
    'tools generate base64': 'text', 'tools qr generate': 'content', 'tools translate text': 'text', 'tools translate detect': 'text', 'tools code run': 'code input', 'tools tts speak': 'text',
    'tournament create': 'name game prize rules', 'tournament join': 'team', 'tree plant': 'name', 'tree rename': 'name',
});

/** Forms by the beginning of their id: true, or 'anonymous' */
export const FORMS = Object.freeze({
    confession_modal: 'anonymous', forum_suggestion_submit: true, 'lfgpm:': true, poll_write_in_submit_: true, embed_create_: true, embed_edit_: true,
    'announce_modal:': true, staff_intro_submit: true, panel_create_modal: true, giveaway_create_modal: true, 'sblineup:note': true, 'cah_blank:': true,
    'build_add_channel_modal:': true, build_add_role_modal: true, build_rename_modal: true, 'bulkroles:': true, journal_log_modal_: true,
    'cfr:warn:': true,   // the content warning a reviewer puts over a confession: members read it
});

const KINDS = {
    words: 'This server filters certain words, and your text has one of them.',
    links: 'This server does not allow the link in your text.',
};

/** The text others would see, or null: { text, anonymous } */
function shownText(interaction) {
    if (interaction.isModalSubmit?.()) {
        const [, how] = Object.entries(FORMS).find(([id]) => interaction.customId.startsWith(id)) ?? [];
        if (!how) return null;
        const text = [...(interaction.fields?.fields?.values?.() ?? [])].map((f) => f.value).filter((v) => typeof v === 'string' && v).join('\n');
        return { text, anonymous: how === 'anonymous' };
    }
    const { options } = interaction;
    const names = SHOWN[[interaction.commandName, options?.getSubcommandGroup?.(false), options?.getSubcommand?.(false)].filter(Boolean).join(' ')];
    return names ? { text: names.split(' ').map((n) => options.getString(n)).filter(Boolean).join('\n'), anonymous: false } : null;
}

/** A stand-in for the chat message these words would have been. A filter that takes it away calls delete(): then nothing is posted. */
function asMessage(source, text, signal) {
    const { guild, channel, client, member } = source;
    return {
        id: source.id, guild, guildId: guild.id, channel, channelId: channel.id, client, member, author: source.user ?? source.author, content: text,
        createdTimestamp: source.createdTimestamp ?? Date.now(), url: `https://discord.com/channels/${guild.id}/${channel.id}`,
        attachments: new Collection(), stickers: new Collection(), embeds: [], components: [], webhookId: null, system: false, flags: { has: () => false },
        mentions: { users: new Collection(), roles: new Collection(), channels: new Collection(), everyone: false },
        unposted: true,
        delete: async () => { if (signal.closed) throw new Error('decided already: the text was let through'); signal.gone?.(); },
    };
}

/** A listed phishing link in an anonymous text, by the server's own settings. */
async function hasListedLink(message) {
    const manager = message.client.phishingDetectionManager;
    const config = await manager?.getConfig?.(message.guild.id);
    if (!config || manager.isExemptChannel(message.channel, config)) return false;
    for (const { domain, url } of manager.extractDomains(message.content)) {
        if (!manager.isWhitelisted(domain, config) && (await lookupListed(domain, url)).listed) return true;
    }
    return false;
}

const FILTERS = [
    ['words', (m, opts) => checkWords(m, opts)],
    ['links', async (m, opts) => (await import('../events/inviteLinkFilter.js')).default.execute(m, opts)],
    ['links', (m, opts) => (opts.dry ? hasListedLink(m) : m.client.phishingDetectionManager?.checkMessage(m))],
    ['links', (m, opts) => checkLinks(m, opts)],
];
/** Discord waits three seconds for the first answer, and the command still has to give it. Some filters ask other servers. */
const LIMIT_MS = 2000;

/** Administrators, and members and channels the server leaves out of all these checks: the same as before the checks of a chat message. */
async function isLeftOut({ guild, member }, message) {
    return member.id === guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator)
        || await isWhitelisted(guild.id, member.id) || await isModerationExemptChannel(message);
}

/**
 * 'words', 'links' or null. Runs the filters in the order of events/messageCreate.js. Only taking the message away is a refusal: a filter
 * that just reports it would leave it in the chat as well. One that fails, or is not done in time, lets the text through, as there.
 */
async function judge(source, text, dry = false) {
    const signal = {}, message = asMessage(source, text, signal), { guild, member } = source;
    if (await isLeftOut(source, message)) return null;
    if (dry && ((await isExempt(member)).exempt || await isPaused(guild.id, guild))) return null;   // the filters ask this themselves, and log it
    let timer;
    const late = new Promise((resolve) => { timer = setTimeout(resolve, LIMIT_MS, 'late'); });
    try {
        for (const [kind, filter] of FILTERS) {
            const gone = new Promise((resolve) => { signal.gone = () => resolve('gone'); });
            // As soon as the filter takes the message away this is decided; what it writes and posts about it goes on by itself.
            const run = (async () => filter(message, { dry }))().then((hit) => (dry && hit ? 'gone' : 'done'), (err) => {
                logger.error(`[OwnWords] ${kind} filter failed: ${err.message}`, { guildId: guild.id });
                return 'done';
            });
            const how = await Promise.race([gone, run, late]);
            if (how === 'gone') return kind;
            if (how === 'late') {
                logger.warn(`[OwnWords] The ${kind} filter took too long, the text was let through`, { guildId: guild.id });
                return null;
            }
        }
        return null;
    } finally {
        clearTimeout(timer);
        signal.closed = true;
    }
}

/** What the person reads, with their text, so that it is not lost. */
function answer(kind, text) {
    const content = `${KINDS[kind]} Nothing was posted. Here is your text, only you can see it:`;
    const body = text.replace(/```/g, "'''");
    return body.length <= 1500
        ? { content: `${content}\n\`\`\`\n${body}\n\`\`\``, allowedMentions: { parse: [] }, flags: 64 }
        : { content, files: [{ attachment: Buffer.from(text, 'utf8'), name: 'your-text.txt' }], allowedMentions: { parse: [] }, flags: 64 };
}

export async function wordsRefused(interaction) {
    if (!interaction.guild || !interaction.channel || !interaction.member?.permissions?.has) return false;
    const shown = shownText(interaction);
    if (!shown?.text) return false;
    const kind = await judge(interaction, shown.text, shown.anonymous);
    if (!kind) return false;
    await interaction.reply(answer(kind, shown.text)).catch((err) => logger.warn(`[OwnWords] The answer did not arrive: ${err.message}`));
    return true;
}

export async function typedWordsRefused(message, path) {
    if (!SHOWN[path] || !message.guild || !message.member) return false;
    // A message in the chat is judged as it stands there and taken away as any other. Its links were looked at before the command
    // (moderate() in events/messageCreate.js), its words were not.
    if (!message.refuse) return !await isLeftOut(message, message) && await checkWords(message);
    const kind = await judge(message, message.content);
    if (kind) await message.refuse(answer(kind, message.content));
    return !!kind;
}

export default { wordsRefused, typedWordsRefused };
