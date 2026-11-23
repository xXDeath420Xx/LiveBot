/*
 * Stream highlights: what one chat line says about the moment, without keeping the line (pure, no I/O).
 *
 *   lineSignals(text, platform) → { emotes, laugh, hype, caps, clip, tokens[] }
 *     emotes  emote-like tokens: Kick's [emote:id:name] codes, the common Twitch / 7TV / BetterTTV emote names, emoji
 *     laugh   1 when the line laughs (lol, lmao, KEKW, LUL, OMEGALUL, ICANT, haha, 😂, 💀 …)
 *     hype    1 when the line is hype (Pog, W, lets go, clutch, insane, 🔥 …)
 *     caps    1 when the line is mostly capitals (shouting)
 *     clip    1 when the line asks for a clip ("clip it", "clip that", "!clip")
 *     tokens  up to 6 normalised words, for "many people typed the same thing" (a burst); counted, never stored
 *
 * The collector keeps only per-minute counts built from these numbers. Message text and who wrote it are never stored.
 * Tested in tests/stream-highlights.test.js.
 */

// Common emotes typed as words (Twitch globals and the usual 7TV / BetterTTV / FrankerFaceZ ones). Lower-cased.
export const EMOTE_WORDS = new Set([
    'kappa', 'kappapride', 'keepo', 'lul', 'lulw', 'kekw', 'kek', 'omegalul', 'pogchamp', 'pog', 'pogu', 'poggers', 'poggies',
    'biblethump', 'kreygasm', 'residentsleeper', 'notlikethis', '4head', 'seemsgood', 'vohiyo', 'heyguys', 'coolcat', 'dansgame',
    'smorc', 'wutface', 'jebaited', 'babyrage', 'pjsalt', 'failfish', 'monkas', 'monkaw', 'monkahmm', 'pepehands', 'sadge',
    'catjam', 'clap', 'ez', '5head', 'pepega', 'pepelaugh', 'icant', 'aware', 'copium', 'stare', 'xdd', 'huh', 'lulcat',
    'peepoclap', 'peepohappy', 'peeposad', 'widepeepohappy', 'pausechamp', 'weirdchamp', 'feelsgoodman', 'feelsbadman',
    'feelsstrongman', 'pepeds', 'catdance', 'ratjam', 'nodders', 'nopers', 'sure', 'hesright', 'gigachad', 'chatting',
    'gachihyper', 'pogslide', 'bedge', 'deadge', 'madge', 'okayge', 'classic', 'omegadance', 'aaaa', 'lmao', 'kekl',
    'trihard', 'cmonbruh', 'blessrng', 'twitchunity', 'ggez', 'pepegaclap', 'dinkdonk', 'kappahd', 'lulsob',
]);
const LAUGH_WORDS = new Set(['lol', 'lool', 'loool', 'lmao', 'lmfao', 'rofl', 'kekw', 'kek', 'kekl', 'lul', 'lulw', 'omegalul', 'icant',
    'pepelaugh', 'xd', 'xdd', 'haha', 'hahaha', 'hehe', 'jaja', 'jajaja', 'lulsob', 'dead', 'deadge']);
const HYPE_WORDS = new Set(['pog', 'pogu', 'poggers', 'pogchamp', 'poggies', 'w', 'ww', 'www', 'hype', 'clutch', 'insane', 'gg', 'ez',
    'holy', 'omg', 'yooo', 'yoooo', 'letsgo', 'letsgooo', 'goated', 'massive', 'huge', 'gigachad', 'pogslide']);
const LAUGH_EMOJI = /[\u{1F602}\u{1F923}\u{1F480}\u{1F606}\u{1F639}]/u;      // 😂 🤣 💀 😆 😹
const HYPE_EMOJI = /[\u{1F525}\u{1F631}\u{1F92F}\u{1F389}\u{1F44F}]/u;       // 🔥 😱 🤯 🎉 👏
const EMOJI = /\p{Extended_Pictographic}/gu;
const KICK_EMOTE = /\[emote:\d{1,12}:([^\]\s]{1,40})\]/g;
const CLIP = /(^|\s)(!clip\b|clip (it|that|this)\b|clipped\b|clip\b)/i;
const MAX_TEXT = 500;

/** "loooool" → "lool", "hahahaha" → "haha", "LETS GOOOO" → "letsgo" style folding so spellings count together. */
export function foldToken(w) {
    let t = String(w || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
    if (!t) return '';
    t = t.replace(/(.)\1{2,}/gu, '$1$1');
    if (/^(ha){2,}h?$/.test(t) || /^(he){2,}$/.test(t)) return 'haha';
    if (/^(ja){2,}$/.test(t)) return 'jaja';
    if (/^lo+l+$/.test(t)) return 'lol';
    if (/^lm+f?a+o+$/.test(t)) return t.includes('f') ? 'lmfao' : 'lmao';
    if (/^w+$/.test(t)) return 'w';
    if (/^x+d+$/.test(t)) return 'xd';
    return t.slice(0, 24);
}

export function lineSignals(text, platform = 'twitch') {
    const raw = String(text ?? '').slice(0, MAX_TEXT);
    let emotes = 0;
    let body = raw;
    if (platform === 'kick') {
        const names = [];
        body = raw.replace(KICK_EMOTE, (_m, name) => { emotes++; names.push(name); return ` ${name} `; });
    }
    emotes += (body.match(EMOJI) || []).length;
    const words = body.split(/\s+/).filter(Boolean);
    const folded = [];
    let laugh = LAUGH_EMOJI.test(body) ? 1 : 0;
    let hype = HYPE_EMOJI.test(body) ? 1 : 0;
    for (const w of words) {
        const f = foldToken(w);
        if (!f) continue;
        if (EMOTE_WORDS.has(f)) emotes++;
        if (LAUGH_WORDS.has(f)) laugh = 1;
        if (HYPE_WORDS.has(f)) hype = 1;
        if (folded.length < 6 && !folded.includes(f)) folded.push(f);
    }
    if (/\blets\s*go+\b/i.test(body)) hype = 1;
    const letters = body.replace(/[^A-Za-z]/g, '');
    const upper = body.replace(/[^A-Z]/g, '');
    const caps = letters.length >= 6 && upper.length / letters.length > 0.7 ? 1 : 0;
    const clip = CLIP.test(body) ? 1 : 0;
    return { emotes, laugh, hype, caps, clip, tokens: folded };
}

/** The start of the UTC minute that holds `ms`. */
export const minuteOf = (ms) => Math.floor(Number(ms) / 60_000) * 60_000;

export default { lineSignals, foldToken, minuteOf, EMOTE_WORDS };
