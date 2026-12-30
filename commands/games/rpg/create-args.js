/**
 * `!rpg character create <name> <class> [race] [backstory...]` typed in chat.
 *
 * The generic word splitter (core/universal-commands.js parseOptions) cannot read this one: it splits on every
 * space and newline, so a quoted race, a multi-line backstory and quotes inside the backstory all fell apart,
 * and the required `class` option swallowed every remaining word, which then failed its choice check and
 * produced only the generic usage line. This reads the raw text instead:
 *   name = first word (or a "quoted phrase")
 *   class = second word, any case
 *   race = the next word, or a "quoted phrase" (a race on the same line as the class)
 *   background:soldier = optional, only when written with no space after the colon
 *   everything after that, newlines and quotes kept, is the backstory
 * A text that starts with an option name gives all of them by name, in any order; each runs to the next name, the backstory to the end:
 *   name:Thorin Oakenshield class:Fighter species:Dwarf background:Soldier
 * Pure: no imports, so it is unit-testable.
 */

export const MAX_NAME = 100;
export const MAX_RACE = 50;
export const MAX_BACKGROUND = 100;
export const MAX_BACKSTORY = 4000;

export const CLASSES = ['barbarian', 'bard', 'cleric', 'druid', 'fighter', 'monk', 'paladin', 'ranger', 'rogue',
    'sorcerer', 'warlock', 'wizard'];

export const CREATE_USAGE = '`!rpg character create <name> <class> [race] [backstory]` - the race is one word, or '
    + '"two words" in quotes; everything after it is your backstory (several lines are fine). Classes: '
    + CLASSES.join(', ') + '.';

const OPEN = new Set(['"', '“', '„']);
const CLOSE = new Set(['"', '”', '“']);
const isSpace = ch => /\s/.test(ch);

/** One word or one "quoted phrase" starting at `pos` (after skipping spaces). null at the end of the text. */
function readToken(s, pos) {
    let i = pos;
    while (i < s.length && isSpace(s[i])) i++;
    if (i >= s.length) return null;
    const start = i;
    if (OPEN.has(s[i])) {
        // A closing quote only counts when whitespace or the end follows it.
        for (let j = i + 1; j < s.length; j++) {
            if (CLOSE.has(s[j]) && (j + 1 >= s.length || isSpace(s[j + 1]))) {
                return { value: s.slice(i + 1, j).trim(), quoted: true, start, end: j + 1 };
            }
        }
    }
    while (i < s.length && !isSpace(s[i])) i++;
    return { value: s.slice(start, i), quoted: false, start, end: i };
}

/** Drop one pair of quotes wrapped around the whole backstory; quotes inside it stay. */
function unwrap(text) {
    const t = text.trim();
    if (t.length >= 2 && OPEN.has(t[0]) && CLOSE.has(t[t.length - 1])) return t.slice(1, -1).trim();
    return t;
}

/** The values given by name, or null when the text does not start with an option name. */
function readNamed(text) {
    const names = [...text.matchAll(/(?<!\S)(name|class|species|race|stats|background|backstory):/gi)];
    if (!names.length || text.slice(0, names[0].index).trim()) return null;
    const out = {};
    for (const [i, m] of names.entries()) {
        const option = m[1].toLowerCase().replace('race', 'species');
        const value = unwrap(text.slice(m.index + m[0].length, option === 'backstory' ? undefined : names[i + 1]?.index));
        if (value) out[option] ??= value;
        if (option === 'backstory') break;   // a "Name:" inside the story is part of the story
    }
    return out;
}

/**
 * @param {string} raw  the text after "create", newlines intact
 * @returns {{args: {name,class,species?,stats?,background?,backstory?}} | {error: string}}
 */
export function parseCreateText(raw) {
    const text = String(raw ?? '');

    const named = readNamed(text);
    const nameTok = named ? { value: named.name } : readToken(text, 0);
    const classTok = named ? { value: named.class } : nameTok && readToken(text, nameTok.end);
    if (!nameTok || !nameTok.value) return { error: `Give your character a name and a class.\nUsage: ${CREATE_USAGE}` };
    if (!classTok || !classTok.value) return { error: `Pick a class for **${nameTok.value}**.\nUsage: ${CREATE_USAGE}` };

    const className = classTok.value.toLowerCase();
    if (!CLASSES.includes(className)) {
        return { error: `\`${classTok.value.slice(0, 40)}\` isn't a class I know. Pick one of: ${CLASSES.join(', ')}.\nUsage: ${CREATE_USAGE}` };
    }

    const args = { ...named, name: nameTok.value, class: className };
    let pos = named ? text.length : classTok.end;   // by name: nothing is left to read by its place

    // Race: the next word or quoted phrase, unless the backstory starts on a new line.
    const upcoming = readToken(text, pos);
    const startsOnNewLine = upcoming && text.slice(pos, upcoming.start).includes('\n');
    // A quoted block that is long or spans lines is the backstory itself, not a race.
    const looksLikeBackstory = upcoming?.quoted && (upcoming.value.includes('\n') || upcoming.value.length > MAX_RACE);
    if (upcoming && !startsOnNewLine && !looksLikeBackstory && upcoming.value) {
        args.species = upcoming.value;
        pos = upcoming.end;
    }

    // Optional `background:soldier` (no space after the colon), before the backstory starts.
    const next = readToken(text, pos);
    const bg = next && !next.quoted && /^background:(\S.*)$/i.exec(next.value);
    if (bg) {
        args.background = readToken(bg[1], 0).value;
        pos = next.end;
    }

    const backstory = unwrap(text.slice(pos));
    if (backstory) args.backstory = backstory;

    if (args.name.length > MAX_NAME) {
        return { error: `That character name is too long: names can be up to ${MAX_NAME} characters and yours was ${args.name.length}.` };
    }
    if (args.species && args.species.length > MAX_RACE) {
        return { error: `That race is too long: it can be up to ${MAX_RACE} characters and yours was ${args.species.length}. `
            + 'If you meant the start of your backstory, put a short race (like "Bear") before it.' };
    }
    if (args.background && args.background.length > MAX_BACKGROUND) {
        return { error: `That background is too long: it can be up to ${MAX_BACKGROUND} characters and yours was ${args.background.length}.` };
    }
    if (args.backstory && args.backstory.length > MAX_BACKSTORY) {
        return { error: `Your backstory is too long: it can be up to ${MAX_BACKSTORY} characters and yours was ${args.backstory.length}. Shorten it and try again.` };
    }
    return { args };
}
