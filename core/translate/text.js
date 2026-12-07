/**
 * Text helpers for translation: hide Discord markup, URLs and code from the engine, decide whether a
 * message is worth translating, and split long text. Pure: no I/O.
 */

// Order matters: fenced code first, then inline code, then the Discord tokens and URLs.
const TOKEN_RE = new RegExp([
    '```[\\s\\S]*?```',
    '`[^`\\n]+`',
    '\\|\\|[\\s\\S]+?\\|\\|',  // ||spoiler||: never sent out, so the translation cannot reveal it
    '<a?:\\w+:\\d+>',          // custom emoji
    '<@[!&]?\\d+>',            // user / role mentions
    '<#\\d+>',                 // channel mentions
    '<t:-?\\d+(?::[a-zA-Z])?>', // timestamps
    'https?:\\/\\/[^\\s<>]+',  // URLs
    '\\[\\d+\\]',               // a literal [n] in the message, so it cannot pass for a placeholder
].join('|'), 'g');

// [n] placeholders: checked live against LibreTranslate (en/de/es), which keeps them intact, unlike
// forms such as ⟦n⟧, {n} or emoji, which it deletes or rewrites.
const PLACEHOLDER_RE = /\[\s*(\d+)\s*\]/g;

/** Replace tokens with [n] placeholders. Returns the masked text and the tokens in order. */
export function maskTokens(text) {
    const tokens = [];
    const masked = String(text ?? '').replace(TOKEN_RE, (m) => {
        tokens.push(m);
        return `[${tokens.length - 1}]`;
    });
    return { masked, tokens };
}

/** Put the tokens back. Tolerates spaces the engine added inside a placeholder. */
export function unmaskTokens(masked, tokens) {
    return String(masked ?? '').replace(PLACEHOLDER_RE, (whole, i) => tokens[Number(i)] ?? whole);
}

/**
 * unmaskTokens, then append (space separated, original order) any token whose placeholder the engine
 * dropped, so mentions, URLs and code are never lost.
 */
export function restoreTokens(masked, tokens) {
    const seen = new Set();
    const out = String(masked ?? '').replace(PLACEHOLDER_RE, (whole, i) => {
        if (tokens[Number(i)] === undefined) return whole;
        seen.add(Number(i));
        return tokens[Number(i)];
    });
    const missing = tokens.filter((_, i) => !seen.has(i));
    return missing.length ? [out, ...missing].join(' ') : out;
}

/** True when the text holds at least 3 letters outside tokens (mentions, emoji, URLs, code). */
export function isTranslatable(text) {
    if (typeof text !== 'string' || !text) return false;
    const rest = text.replace(TOKEN_RE, ' ');
    const letters = rest.match(/\p{L}/gu);
    return !!letters && letters.length >= 3;
}

/**
 * Auto channels reply under every message, so they only act on text that is plainly a sentence:
 * at least 2 words and 8 letters once tokens (mentions, URLs, code, spoilers) are masked out.
 * "lol", "nice", "yes" and "nice one" are left alone.
 */
export function isWorthAutoTranslating(text) {
    if (typeof text !== 'string' || !text) return false;
    const rest = maskTokens(text).masked.replace(PLACEHOLDER_RE, ' ');
    const words = rest.split(/\s+/).filter((w) => /\p{L}/u.test(w));
    const letters = rest.match(/\p{L}/gu);
    return words.length >= 2 && !!letters && letters.length >= 8;
}

/** Case-insensitive equality ignoring punctuation and whitespace: is a "translation" just the source again? */
export function sameTextLoosely(a, b) {
    const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    return norm(a) === norm(b);
}

/**
 * Split into chunks of at most `max` characters, preferring newlines, then sentence ends, then spaces.
 * Nothing is dropped: chunks.join('') === text.
 */
export function splitChunks(text, max = 1800) {
    const s = String(text ?? '');
    const chunks = [];
    let rest = s;
    while (rest.length > max) {
        const win = rest.slice(0, max);
        let cut = win.lastIndexOf('\n') + 1;
        if (cut < max * 0.3) {
            const m = [...win.matchAll(/[.!?…]\s/g)].pop();
            cut = m ? m.index + m[0].length : 0;
        }
        if (cut < max * 0.3) cut = win.lastIndexOf(' ') + 1;
        if (cut < 1) cut = max;
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    if (rest.length || !chunks.length) chunks.push(rest);
    return chunks;
}
