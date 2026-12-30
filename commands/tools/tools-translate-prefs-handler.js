// Member preferences under /tools translate: my-language, opt-out, opt-in.
// Kept apart from tools-translate-handler.js so tests can import it without discord.js or the database.
import { LANGUAGE_META, parseLanguageInput } from '../../core/translate/langs.js';

const UNKNOWN_LANGUAGE = "I don't know that language. Try a name like French, Deutsch, or pt-BR.";
const SAVE_FAILED = "Couldn't save that right now — try again in a minute.";

async function defaultSetUserLanguage(userId, lang) {
    return (await import('../../core/translate/config.js')).setUserLanguage(userId, lang);
}
async function defaultSetUserOptOut(userId, optedOut) {
    return (await import('../../core/translate/config.js')).setUserOptOut(userId, optedOut);
}

function say(interaction, content) {
    return interaction.reply({ content, ephemeral: true, allowedMentions: { parse: [] } });
}

async function save(interaction, fn, okText) {
    let result;
    try {
        result = await fn();
    } catch {
        return say(interaction, SAVE_FAILED);
    }
    // The store's setters report a failed write by returning false instead of throwing.
    if (result === false) return say(interaction, SAVE_FAILED);
    return say(interaction, okText);
}

export async function handleMyLanguage(interaction, deps = {}) {
    const setUserLanguage = deps.setUserLanguage ?? defaultSetUserLanguage;
    const code = parseLanguageInput(interaction.options.getString('language'));
    const userId = interaction.user.id;
    if (code === 'auto') {
        return save(interaction, () => setUserLanguage(userId, null), 'Translations for you will use your Discord language.');
    }
    if (!code) return say(interaction, UNKNOWN_LANGUAGE);
    return save(interaction, () => setUserLanguage(userId, code), `Translations for you will be in ${LANGUAGE_META[code].label}.`);
}

export async function handleOptOut(interaction, deps = {}) {
    const setUserOptOut = deps.setUserOptOut ?? defaultSetUserOptOut;
    return save(interaction, () => setUserOptOut(interaction.user.id, true), "Your messages won't be translated any more, and translations of your speech won't be read aloud. The chat reader goes on: `/voice privacy opt-out` stops that.");
}

export async function handleOptIn(interaction, deps = {}) {
    const setUserOptOut = deps.setUserOptOut ?? defaultSetUserOptOut;
    return save(interaction, () => setUserOptOut(interaction.user.id, false), 'Your messages can be translated again.');
}
