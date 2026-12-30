/*
 * Pure helpers for translated voice captions, and what people in the channel are told about them. No DB, no Discord
 * client: the manager injects the translate and detect functions, so everything here is testable on its own.
 */

import { escapeMarkdown } from 'discord.js';
import { lineTag, matchServerLang, pickServerCandidate, MAX_TARGETS, whisperCode } from './langs.js';

export const MAX_CAPTION = 2_000;
const MIN_DETECT_CONFIDENCE = 0.5;

/**
 * The caption text: the original, then one Discord subtext line per translation.
 * Only the spoken and translated words are escaped, never the `-# ` prefix or the flag (a flagless language gets its English name and a colon).
 * @param {{ text: string, translations?: Array<{ lang: string, text: string }> }} item
 */
export function captionContent(item) {
    const lines = [escapeMarkdown(String(item.text ?? ''))];
    for (const t of item.translations || []) {
        lines.push(`-# ${lineTag(t.lang)} ${escapeMarkdown(String(t.text ?? ''))}`);
    }
    return lines.join('\n').slice(0, MAX_CAPTION);
}

// The bot's translator asks Google first (core/translate/translator.js), so every notice about translated captions says so.
const GOES_TO_GOOGLE = 'Their text goes to Google Translate, not the audio and not who said it. To keep yours out of that, type `/tools translate opt-out`.';

/** Posted in the voice channel and the caption channel when captions start. resumed: they go on after a restart of the bot. */
export function startNotice({ channel, starter, sessionId, translated = false, summary = false, resumed = false }) {
    const who = escapeMarkdown(String(starter ?? ''));
    return `🔴 **This voice channel is being transcribed${resumed ? ' again' : ''}** (session #${sessionId}). `
        + (resumed ? `The bot restarted, so the live captions ${who} started for ${channel} go on. ` : `${who} started live captions for ${channel}. `)
        + 'What you say here is turned into text and posted to the server. Audio is not recorded or kept.\n'
        + (translated ? `The captions are also translated. ${GOES_TO_GOOGLE}\n` : '')
        + (summary ? 'After the end, our own language model writes a short summary of it.\n' : '')
        + 'Don\'t want to be included? Use `/voice privacy opt-out` — it applies immediately, in every server.';
}

/** Posted once for each person who joins while captions run. */
export function joinNotice({ name, optedOut = false, translated = false, summary = false }) {
    const who = escapeMarkdown(String(name ?? ''));
    if (optedOut) return `ℹ️ ${who}, this channel is being transcribed — you've opted out, so you won't be included.`;
    return `🔴 ${who}, this voice channel is being transcribed. Use \`/voice privacy opt-out\` if you don't want to be included.`
        + (translated ? ` The captions are also translated. ${GOES_TO_GOOGLE}` : '')
        + (summary ? ' After the end, our own language model writes a short summary of it.' : '');
}

/** Posted when translated captions are switched on while captions already run: the notice at the start did not say it. */
export const TRANSLATED_NOW_NOTICE = `The captions of this voice channel are translated from now on. ${GOES_TO_GOOGLE}`;

/** Parakeet TDT 0.6B v3's languages, as whisper codes (our 'pb' is whisper's 'pt'). */
export const PARAKEET_LANGUAGES = new Set(['bg', 'hr', 'cs', 'da', 'nl', 'en', 'et', 'fi', 'fr', 'de', 'el', 'hu', 'it', 'lv', 'lt', 'mt', 'pl', 'pt', 'ro', 'sk', 'sl', 'es', 'sv', 'ru', 'uk']);
export const parakeetHears = (code) => PARAKEET_LANGUAGES.has(whisperCode(code) ?? code);

/**
 * Which whisper model hears one member's phrase, and in which language. The English models turn German into
 * unrelated English ("Deutsch ist eine schöne Sprache" came out "I have been working with you for a long time"), so
 * a member who saved another language gets the multilingual model pinned to it even when captions are not
 * translated. With translated captions everyone else gets the multilingual model too, pinned to a saved language
 * or detecting one; a member who saved English gets the English model. `whisperLang` is the saved language when it was pinned, for resolveLanguage.
 * @returns {{ model: string, language: string|null, whisperLang: string|null }}
 */
export function phraseWhisper({ translating, savedLanguage, multiAvailable, model, englishModel = 'fast', parakeetAvailable = false, serverLanguages = [] }) {
    const pinned = savedLanguage ? whisperCode(savedLanguage) : null;
    // Parakeet (~1 s a phrase, against 4-8 s for multilingual whisper) when every language involved is one of its 25.
    // It detects the language itself, so a bilingual member is heard right in either; the caption's language then
    // comes from the text (whisperLang null), with the saved language as the fallback.
    if (parakeetAvailable && translating && serverLanguages.length && serverLanguages.every(parakeetHears)) {
        return { model: 'parakeet', language: null, whisperLang: null };
    }
    if (parakeetAvailable && !translating && pinned && pinned !== 'en' && parakeetHears(savedLanguage)) {
        return { model: 'parakeet', language: null, whisperLang: null };
    }
    // Someone who saved English is heard by the English model (~3 s a phrase, against ~4-8 s multilingual), which
    // keeps the one multilingual server free for the members who need it. Still translated from English.
    if (translating && pinned === 'en') return { model: englishModel, language: null, whisperLang: savedLanguage };
    if (translating) return { model: 'multilingual', language: pinned || 'auto', whisperLang: pinned ? savedLanguage : null };
    if (multiAvailable && pinned && pinned !== 'en') return { model: 'multilingual', language: pinned, whisperLang: savedLanguage };
    return { model, language: null, whisperLang: null };
}

/**
 * The languages a call's captions are translated into: the ones the people in the voice channel saved (that the
 * server offers), the server's first language when someone there saved none, and the read-aloud language. With
 * nobody's language known, all of the server's. One server lists 8 languages and its call reads English and
 * German: one translation a phrase instead of five, so captions arrive sooner and Google is asked a fifth as often.
 * @param {string[]} serverLanguages  the server's caption languages, in order
 * @param {(string|null)[]} saved     one entry per person in the call: their saved language, or null
 */
export function audienceLanguages(serverLanguages, saved, speakLang = null) {
    if (!Array.isArray(serverLanguages) || !serverLanguages.length) return [];
    const wanted = new Set();
    for (const lang of saved ?? []) {
        const match = lang ? matchServerLang(lang, serverLanguages) : null;
        wanted.add(match ?? serverLanguages[0]);
    }
    if (speakLang && serverLanguages.includes(speakLang)) wanted.add(speakLang);
    return wanted.size ? serverLanguages.filter(l => wanted.has(l)) : serverLanguages;
}

/**
 * Which language was spoken, limited to the server's languages, or null when we should not translate.
 * Whisper's own answer wins; otherwise detect() must be at least 50% sure.
 */
export async function resolveLanguage(text, whisperLang, languages, detect, fallbackLang = null) {
    if (whisperLang) return matchServerLang(whisperLang, languages);
    try {
        const found = pickServerCandidate(await detect(text), languages, MIN_DETECT_CONFIDENCE)?.lang ?? null;
        // Too short to tell ("Hallo."): the member's saved language, when the server offers it.
        return found ?? (fallbackLang ? matchServerLang(fallbackLang, languages) : null);
    } catch { return fallbackLang ? matchServerLang(fallbackLang, languages) : null; }
}

/**
 * Translate `text` into the server languages except `detected`, in `languages` order, at most MAX_TARGETS of them
 * (the first ones, so a 50-language server still gets a short caption). `speakLang`, the read-aloud language, is
 * always one of the targets when the server offers it, taking the last place if it would fall outside the cap.
 * Failed or empty translations are dropped; this never throws.
 * @param {(text: string, opts: { to: string, from: string }) => Promise<{ text: string } | null>} translate
 */
export async function translationsFor(text, detected, languages, translate, { speakLang = null } = {}) {
    if (!detected) return [];
    const all = languages.filter(l => l !== detected);
    let chosen = all.slice(0, MAX_TARGETS);
    if (speakLang && all.includes(speakLang) && !chosen.includes(speakLang)) chosen = [...chosen.slice(0, MAX_TARGETS - 1), speakLang];
    const targets = all.filter(l => chosen.includes(l));
    const results = await Promise.all(targets.map(async to => {
        try {
            const r = await translate(text, { to, from: detected });
            return r?.text ? { lang: to, text: r.text } : null;
        } catch { return null; }
    }));
    return results.filter(Boolean);
}

/**
 * Posting order for captions whose translations finish at different times. claim() reserves the
 * next place synchronously; `await slot.turn` resolves once every earlier claim has called done().
 * done() is idempotent, so call it from a finally block.
 */
export function createPostQueue() {
    let tail = Promise.resolve();
    return {
        claim() {
            const prev = tail;
            let release;
            tail = new Promise(r => { release = r; });
            let finished = false;
            return {
                turn: prev,
                done() { if (!finished) { finished = true; release(); } },
            };
        },
    };
}
