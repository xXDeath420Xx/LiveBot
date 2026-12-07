/*
 * Pure helpers for translated voice captions. No DB, no Discord client: the manager injects the
 * translate and detect functions, so everything here is testable on its own.
 */

import { escapeMarkdown } from 'discord.js';
import { lineTag, matchServerLang, pickServerCandidate, MAX_TARGETS } from './langs.js';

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

/**
 * Which language was spoken, limited to the server's languages, or null when we should not translate.
 * Whisper's own answer wins; otherwise detect() must be at least 50% sure.
 */
export async function resolveLanguage(text, whisperLang, languages, detect) {
    if (whisperLang) return matchServerLang(whisperLang, languages);
    try {
        return pickServerCandidate(await detect(text), languages, MIN_DETECT_CONFIDENCE)?.lang ?? null;
    } catch { return null; }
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
