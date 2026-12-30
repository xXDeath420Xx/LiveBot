/**
 * The emoji in a message, each one whole (core/emoji-stats-manager.js counts them, migrations/700 counts past days again).
 *
 * Unicode's own list of emoji (RGI_Emoji) keeps a flag, a family or a keycap in one piece; a skin tone is dropped, so a thumbs up is
 * one emoji whoever sends it. A server's own emoji (<:name:id>) are told apart by their id.
 */
const CUSTOM = /<(a?):(\w+):(\d+)>/g;
const STANDARD = /\p{RGI_Emoji}/gv;
const WHOLE = /^\p{RGI_Emoji}$/v;

function withoutSkinTone(emoji) {
    const base = emoji.replace(/\p{Emoji_Modifier}/gu, '');
    // Some are a plain character until the colour mark (U+FE0F) follows; the skin tone stood in its place.
    return base === emoji || WHOLE.test(base) ? base : base.replace(/^(.)/u, '$1\uFE0F');
}

/**
 * @param {string} text
 * @returns {{ id: string, name: string, custom: boolean, animated: boolean, count: number }[]} each different emoji once, in order
 */
export function emojiIn(text) {
    const found = new Map();
    const add = (id, name, custom, animated) => {
        const seen = found.get(id);
        if (seen) seen.count++; else found.set(id, { id, name, custom, animated, count: 1 });
    };
    const rest = String(text ?? '').replace(CUSTOM, (_, a, name, id) => { add(id, name, true, a === 'a'); return ' '; });
    for (const [emoji] of rest.matchAll(STANDARD)) { const e = withoutSkinTone(emoji); add(e, e, false, false); }
    return [...found.values()];
}
