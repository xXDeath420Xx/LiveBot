/**
 * Pure logic for the right-click Translate command: which language to translate into, and how the
 * reply looks. No database and no Discord connection, so tests run offline (the command module
 * injects everything that does I/O).
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import { LANGUAGE_META, localeToLang, lineTag, matchServerLang, MAX_TARGETS } from './langs.js';
import { chunkText } from '../modmail-format.js';

const MAX_TEXT = 1900;
const FAILED = "Couldn't translate that right now — try again in a minute.";

/**
 * Order: the member's saved translation language, the language their bot replies already use
 * (stored by the i18n layer), their Discord client locale, then English. Each guess only counts
 * when the server offers that language.
 */
export function resolveTargetLanguage({ prefs, storedLocale, locale, languages }) {
    const offered = Array.isArray(languages) ? languages : [];
    if (prefs?.language) return prefs.language;
    for (const candidate of [storedLocale, locale]) {
        const lang = localeToLang(candidate);
        if (lang && offered.includes(lang)) return lang;
    }
    return 'en';
}

function englishName(code) {
    return LANGUAGE_META[code]?.label ?? String(code).toUpperCase();
}

function languageButtons(messageId, codes) {
    const row = new ActionRowBuilder();
    // Discord allows 5 buttons in a row: the server's languages in saved order, the first 5.
    for (const code of codes.slice(0, MAX_TARGETS)) {
        const meta = LANGUAGE_META[code];
        // A language with no flag (Esperanto, Basque, Galician) gets a plain button: the label carries the name.
        const button = new ButtonBuilder()
            .setCustomId(`translate:${messageId}:${code}`)
            .setLabel(meta.name)
            .setStyle(ButtonStyle.Secondary);
        if (meta.flag) button.setEmoji(meta.flag);
        row.addComponents(button);
    }
    return row;
}

/**
 * Build the ephemeral reply for one message. `translate` is injected; a null result (both engines
 * down) gives the friendly failure notice. When the message is already in the target language the
 * reply offers buttons for the other server languages instead; `hint` says what to do where there are none.
 * A translation longer than one message goes on in `more`.
 */
export async function buildReply({ text, to, languages, messageId = '0', guildId = null, hint = null, translate }) {
    const result = await translate(text, { to, guildId, priority: 'user' });
    if (!result) return { content: FAILED, ephemeral: true };

    if (matchServerLang(result.from, [to]) === to) {
        const others = (Array.isArray(languages) ? languages : []).filter(c => c !== to && LANGUAGE_META[c]);
        const reply = { content: `That message is already in ${englishName(to)}.`, ephemeral: true };
        if (others.length) {
            reply.content += ' Translate it into:';
            reply.components = [languageButtons(messageId, others)];
        } else if (hint) reply.content += ` ${hint}`;
        return reply;
    }

    const fromName = LANGUAGE_META[result.from] ? englishName(result.from) : null;
    const header = fromName
        ? `**Translated from ${fromName}** ${lineTag(result.from)}→${lineTag(to)}`
        : `**Translated** →${lineTag(to)}`;
    const [first, ...more] = chunkText(String(result.text), MAX_TEXT);
    return { content: `${header}\n${first ?? ''}`, ephemeral: true, ...(more.length ? { more } : {}) };
}
