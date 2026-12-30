/*
 * Typed commands: which words belong to a `name:value` (core/universal-commands.js parseOptions gives out the others).
 *
 * `/rpg campaign create name:My Story type:homebrew` used to take only "My". A text given by name now runs to the next option name or to
 * the end of the line, and quotes mark a value exactly: name:"My Story".
 *
 * What worked before keeps its meaning. A value still ends after its first word, and the words behind it go to the options still open, when
 *   - the option takes one word by nature: a mention, a number, a yes or no, a choice, a user name, a link, a colour, a time
 *     (`duration:1h being annoying`). It takes more only when they can only be its own: a choice, role, channel or member with that whole
 *     name, a list ("mon, thu"), a date with a time ("2026-12-29 18:00", "in 30 minutes");
 *   - something required is still missing and the words behind fill it: `time:2h Stretch your legs`, `name:Hat 100 role`;
 *   - each further word is meant for another open option: `reason:spam 7d`, `reason:spam @someone`, `reason:spam 7` (days of messages to delete).
 * Pure: no database, no Discord.
 */
const STRING = 3, INTEGER = 4, BOOLEAN = 5, USER = 6, CHANNEL = 7, ROLE = 8, MENTIONABLE = 9, NUMBER = 10, ATTACHMENT = 11;

export const TRUE = new Set(['true', 'yes', 'y', '1', 'on', 'enable', 'enabled']);
export const FALSE = new Set(['false', 'no', 'n', '0', 'off', 'disable', 'disabled']);

export const looksLikeUser = (s) => /^<@!?\d+>$/.test(s);
export const looksLikeChannel = (s) => /^<#\d+>$/.test(s);
export const looksLikeRole = (s) => /^<@&\d+>$/.test(s);

/**
 * A channel option limited to voice and stage channels (2, 13), whose names may contain spaces (text channel names cannot): typed
 * `/voice join Chill Lounge` keeps the whole name for it (2026-11-22).
 */
export const isVoiceNameOption = (def) => def?.type === CHANNEL && Array.isArray(def.channel_types) && def.channel_types.length > 0
    && def.channel_types.every((t) => t === 2 || t === 13);

/** The choice a typed text names: its value, the name people see, or that name without its price and whatever the case, spaces and punctuation. */
export const looseName = (x) => String(x).split(' — ')[0].toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
export function choiceNamed(choices, typed) {
    const want = String(typed).trim().toLowerCase();
    return choices.find((c) => String(c.value).toLowerCase() === want || String(c.name).toLowerCase() === want)
        ?? (looseName(want) ? choices.find((c) => looseName(c.value) === looseName(want) || looseName(c.name) === looseName(want)) : undefined);
}

/** Whether a typed word clearly belongs to this option rather than to free text before it. */
export function fitsOption(def, word) {
    const w = String(word ?? '');
    if (Array.isArray(def.choices) && def.choices.length) {
        return def.choices.some((c) => String(c.value).toLowerCase() === w.toLowerCase() || String(c.name).toLowerCase() === w.toLowerCase());
    }
    if (def.type === BOOLEAN) return TRUE.has(w.toLowerCase()) || FALSE.has(w.toLowerCase());
    if (def.type === INTEGER) return /^-?\d+$/.test(w);
    if (def.type === NUMBER) return /^-?\d+(\.\d+)?$/.test(w);
    if (def.type === USER) return looksLikeUser(w);
    if (def.type === CHANNEL) return looksLikeChannel(w);
    if (def.type === ROLE) return looksLikeRole(w);
    if (def.type === MENTIONABLE) return looksLikeUser(w) || looksLikeRole(w);
    return false;
}

// ── What a text option holds, by its name ─────────────────────────────────────
const LINK = /(?:^|[-_])(?:url|link|image|thumbnail|website)$/;
const COLOUR = /(?:^|[-_])(?:colou?r\d?|hex|base)$/;
const EMOJI = /(?:^|[-_])(?:emoji|reaction)$/;
const ONE_WORD = /(?:^|[-_])(?:ids?|slug|handle|usernames?|user|streamer|twitch|account|shop|domain|ip|prefix|token|key|weight|thc|month)$/;
const TIME = /(?:^|[-_])(?:duration|times?|date|start|end|when|due|estimate|setup)$|^schedule-value$/;
/** Where the name of an option says something else than usual: { path: { option: kind } }. */
export const EXCEPTIONS = Object.freeze({
    'cc run': { name: 'word' },                    // the command's name; its own words follow
    'admin blocklist add': { message: 'word' },    // a link to the message; a label follows
    'manage commands create': { 'response-or-role-id': 'text' },
    'manage commands edit': { 'response-or-role-id': 'text' },
});
export function kindOf(def, path = '') {
    if (def.type !== STRING) return 'typed';
    if (def.choices?.length) return 'choice';
    return EXCEPTIONS[path]?.[def.name] ?? (TIME.test(def.name) ? 'time' : [LINK, COLOUR, EMOJI, ONE_WORD].some((r) => r.test(def.name)) ? 'word' : 'text');
}

const SPAN = /^(?:\d+(?:[.,]\d+)?(?:s|secs?|m|mins?|h|hrs?|d|w|mo|y))+$/i;                                   // 90s, 1h30m, 7d
const CLOCK = /^(?:[01]?\d|2[0-4])(?::[0-5]\d){1,2}(?:am|pm)?$|^(?:1[0-2]|[1-9])(?:am|pm)$/i;                  // 20:30, 8pm
const DATE = /^\d{1,4}[-./]\d{1,2}(?:[-./]\d{1,4})?$/;                                                         // 2026-12-29, 03-15
const MONTH = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?),?$/i;
const UNIT = /^(?:second|sec|minute|min|hour|hr|day|week|month|year)s?$/i;
const TIME_WORD = /^(?:\d+(?:st|nd|rd|th)|am|pm|in|at|on|next|every|today|tonight|tomorrow|noon|midnight|(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?|utc|gmt|[ecmp][sd]?t|cest|cet|bst|ist|jst|a[ew][sd]t|<t:\d+(?::\w)?>),?$/i;
/** Whether all these words together are one date, time or length: "2026-12-29 18:00", "Friday 9pm EST", "in 30 minutes", "15 March", "15 12:00". */
const isTime = (words) => words.every((w, i) => [SPAN, CLOCK, DATE, MONTH, UNIT, TIME_WORD].some((r) => r.test(w))
    || (/^\d+,?$/.test(w) && ([UNIT, MONTH, CLOCK].some((r) => r.test(words[i + 1])) || MONTH.test(words[i - 1]))));

const NUMBERS = /^\d+[,;]?$/;
const EMOJIS = /^<a?:\w+:\d+>|^\p{Extended_Pictographic}/u;

/** A word that can only be meant for this option, whatever stands before it. */
function canOnlyMean(def, word) {
    if (def.type !== STRING) return [USER, CHANNEL, ROLE, MENTIONABLE].includes(def.type) && fitsOption(def, word);
    if (def.choices?.length) return false;
    if (LINK.test(def.name)) return /^https?:\/\//i.test(word);
    if (COLOUR.test(def.name)) return /^#[0-9a-f]{3,8}$/i.test(word);
    if (EMOJI.test(def.name)) return EMOJIS.test(word);
    if (/duration|estimate|setup/.test(def.name)) return SPAN.test(word);
    if (/date|due/.test(def.name)) return DATE.test(word);
    return TIME.test(def.name) && (CLOCK.test(word) || SPAN.test(word));
}

/** The order in which words nobody named are given out: the required options first. */
const inOrder = (open) => [...open.filter((o) => o.required), ...open.filter((o) => !o.required)];

/**
 * `reason:spam 7d @someone`: the options all these words are meant for ({ name: word }), or null when one of them is just a word. A yes or no, a
 * choice or a number counts when it is that option's turn; a bare number for an optional option only right behind the command's main text
 * (`sound:airhorn 50`), since names end in numbers too (`game:Diablo 4`).
 */
function meantForOthers(def, words, open, defs) {
    const listed = defs.filter((o) => o.type !== ATTACHMENT);
    const neighbour = listed[listed.indexOf(def) + 1];
    const out = {};
    for (const word of words) {
        const left = inOrder(open).filter((o) => !(o.name in out));
        const [turn] = left;
        const o = left.find((x) => canOnlyMean(x, word)) ?? (turn && fitsOption(turn, word)
            && (turn.required || ![INTEGER, NUMBER].includes(turn.type) || (def.required && turn === neighbour)) ? turn : null);
        if (!o) return null;
        out[o.name] = word;
    }
    return out;
}

/** Whether the words behind a value are just what the missing required options wait for: `name:Hat 100 role`. */
function fillsRequired(needed, words) {
    const left = [...words];
    return needed.length > 0 && needed.every((o) => {
        const at = [USER, CHANNEL, ROLE, MENTIONABLE].includes(o.type) ? left.findIndex((w) => fitsOption(o, w)) : fitsOption(o, left[0]) ? 0 : -1;
        if (at === -1) return false;
        left.splice(at, 1);
        return true;
    });
}

// ── Names with spaces ─────────────────────────────────────────────────────────
const has = (cache, test) => typeof cache?.some === 'function' && cache.some(test);
/** Whether the server has a role, a channel or a member with this whole name (the same comparison as in core/message-context-adapter.js). */
function isNameOf(def, text, guild) {
    const n = text.toLowerCase();
    if (def.type === ROLE || def.type === MENTIONABLE) { if (has(guild?.roles?.cache, (r) => r.name.toLowerCase() === n.replace(/^@/, ''))) return true; }
    if (def.type === CHANNEL) return has(guild?.channels?.cache, (c) => c.name?.toLowerCase() === n.replace(/^#/, ''));
    return (def.type === USER || def.type === MENTIONABLE) && has(guild?.members?.cache, (m) => m.displayName?.toLowerCase() === n || m.user?.username?.toLowerCase() === n);
}
/** How many of the words, from the first on, make up one name: the longest that fits, else 1. */
function longest(words, fits) {
    for (let n = Math.min(words.length, 12); n > 1; n--) if (fits(words.slice(0, n).join(' '))) return n;
    return 1;
}

/** How many of the words name one of an option's choices: of "great ball 2" the first two. */
export const choiceLength = (def, words) => longest(words, (text) => !!choiceNamed(def.choices, text));

const CLOSING = { '"': '"”“', '“': '”"', '„': '“”"', '«': '»' };
/** How many of the words that follow belong to a value that opens with a quote; -1 when no quote opens, or none closes it before the next one opens. */
function wordsInQuotes(first, following) {
    const closing = CLOSING[first[0]];
    if (!closing) return -1;
    if (first.length > 1 && closing.includes(first.at(-1))) return 0;
    const at = following.findIndex((w) => closing.includes(w.at(-1)) || /^(?:[\w-]+:)?["“„«]/.test(w));
    return at === -1 || !closing.includes(following[at].at(-1)) || /^(?:[\w-]+:)?["“„«]./.test(following[at]) ? -1 : at + 1;
}

/** How many of its words a value takes, and what it leaves to others by name: { n, others }. */
function measure(def, words, { open, defs, needed, guild, path }) {
    if (words.length < 2) return { n: words.length };
    const kind = kindOf(def, path);
    if (isVoiceNameOption(def)) return { n: looksLikeChannel(words[0]) ? 1 : words.length };
    if (kind === 'typed') return { n: /^<|^\d+$/.test(words[0]) ? 1 : longest(words, (text) => isNameOf(def, text, guild)) };
    if (kind === 'choice') return { n: choiceLength(def, words) };

    const sameMention = [looksLikeUser, looksLikeChannel, looksLikeRole].find((test) => test(words[0]));
    if (sameMention && words.every((w) => sameMention(w))) return { n: words.length };     // `channels:#one #two`
    const others = meantForOthers(def, words.slice(1), open, defs);
    if (others) return { n: 1, others };
    if (kind === 'time' && !open.some((o) => kindOf(o, path) === 'time') && isTime(words)) return { n: words.length };
    if (kind !== 'text' || /^\d{17,20}$/.test(words[0])) {
        if (!open.length && [NUMBERS, EMOJIS].some((r) => words.every((w) => r.test(w)))) return { n: words.length };   // `id:12 15 18`, nobody else to take them
        let n = 1;
        while (n < words.length && /[,;]$/.test(words[n - 1])) n++;                          // `days:mon, thu`
        return { n };
    }
    if (needed.some((o) => o.type === STRING && !o.choices?.length) || fillsRequired(needed, words.slice(1))) return { n: 1 };
    // A ban must not last for ever because its length was read as part of the reason.
    const length = def.name === 'reason' && open.find((o) => o.name === 'duration');
    const last = words.at(-1);
    if (length && (SPAN.test(last) || fitsOption(length, last))) return { n: words.length - 1, others: { duration: last } };
    return { n: words.length };
}

/**
 * Take the named options out of a typed line.
 * @param {object[]} defs     the options, as Discord lists them
 * @param {string[]} tokens   the words after the command
 * @param {{ guild?: object, path?: string }} [at]
 * @returns {{ args: Record<string, string>, rest: string[] }} the named values, and the words nobody named, in their order
 */
export function namedValues(defs, tokens, { guild = null, path = '' } = {}) {
    const byName = new Map(defs.map((o) => [o.name, o]));
    // Only an option's own name counts: links and times have colons too.
    const optionAt = (word) => {
        const m = /^--([a-z0-9_-]+)$/i.exec(word) || /^([a-z0-9_-]+):(.*)$/i.exec(word);
        const def = m && byName.get(m[1].toLowerCase());
        return def ? { def, value: m[2] || '' } : null;
    };
    const rest = [], given = [];
    for (let i = 0; i < tokens.length; i++) {
        const hit = optionAt(tokens[i]);
        if (!hit) { (given.at(-1)?.words ?? rest).push(tokens[i]); continue; }
        // `name: My Story` and `--name My Story`: the value starts with the next word, unless that is an option itself.
        const first = hit.value || (i + 1 < tokens.length && !optionAt(tokens[i + 1]) ? tokens[++i] : '');
        const inQuotes = first ? wordsInQuotes(first, tokens.slice(i + 1)) : -1;
        const typed = [first, ...tokens.slice(i + 1, i + 1 + Math.max(0, inQuotes))].join(' ');
        given.push({ def: hit.def, words: inQuotes < 0 && first ? [first] : [], typed, exact: inQuotes < 0 ? null : typed.slice(1, -1).trim() });
        i += Math.max(0, inQuotes);
    }

    const open = defs.filter((o) => o.type !== ATTACHMENT && !given.some((g) => g.def === o));
    const needed = open.filter((o) => o.required).slice(rest.length);      // the words in front fill the first of them, one by one
    const args = {};
    for (const { def, words, typed, exact } of given) {
        const still = open.filter((o) => !(o.name in args));
        if (exact !== null) {
            // Words behind the closing quote are for other options. When none of those can take them, the quotes were part of the text:
            // text:"To be or not to be" - Shakespeare
            const others = meantForOthers(def, words, still, defs);
            const lost = !others && kindOf(def, path) === 'text' && !still.some((o) => o.type === STRING && !o.choices?.length);
            args[def.name] = lost ? [typed, ...words].join(' ') : exact;
            if (others) Object.assign(args, others); else if (!lost) rest.push(...words);
            continue;
        }
        const { n, others = {} } = measure(def, words, { open: still, defs, needed: needed.filter((o) => !(o.name in args)), guild, path });
        args[def.name] = words.slice(0, n).join(' ');
        Object.assign(args, others);
        rest.push(...words.slice(n + Object.keys(others).length));
    }
    return { args, rest };
}
