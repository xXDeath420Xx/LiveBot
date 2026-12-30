/*
 * A used command in words, for the "Command Used" card and the Action log (2026-12-29): the whole command as one types it
 * ("/qotd post"), and its options ("channel: #off-topic", "enabled: on").
 *
 * What somebody wrote is never repeated: a message, a reason, a note, a password, a prompt. The option is named and nothing
 * more ("message: not shown here"), because the log is read by more people than the answer was meant for; where a text
 * matters to moderators (a ban's reason), its own log card has it. Shown are the things picked from a list: members,
 * channels, roles, on and off, numbers, choices, and the few texts that can hold nothing else (a colour, a duration, an id).
 * Commands that answer in private because of what they say are named without options (core/command-registration.js).
 *
 * Pure: core/command-log.js reads the options from Discord, core/audit-words.js shows the rows.
 */
import { isPrivateTextPath } from './command-registration.js';

export const NOT_SHOWN = 'not shown here';
/** Discord's option types. */
const T = { STRING: 3, INTEGER: 4, BOOLEAN: 5, USER: 6, CHANNEL: 7, ROLE: 8, MENTIONABLE: 9, NUMBER: 10, FILE: 11 };

// Their answers are not private in the sense of the list, but what is typed into them, or picked from a list of their own, is somebody's own.
// Nor is it said whom a member reported, which that person may read in the log, or whose messages were erased: the name would stay behind.
const OWN_BUSINESS = /^(?:engage (?:birthday|report)|cannabis|grow journal|(?:settings )?words|(?:utilities )?erase)(?: |$)/;

/** Commands whose options are not even named. */
export function keepsOptionsPrivate(path, args = null) {
    return isPrivateTextPath(path, args) || OWN_BUSINESS.test(String(path || ''));
}

/** Uses that are not logged at all, because the card would say who wrote something that is posted without a name. */
export function isUnnamed(path, valueOf = () => null) {
    return path === 'fun confess' || (path === 'engage suggest submit' && String(valueOf('anonymous')) === 'true');
}

// A text option is shown when both its name and what is in it say that it can hold nothing personal.
const LENGTH_OF_TIME = /\d{1,6}(?:[.:]\d{1,6}){0,2}\s?(?:(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|mo|months?|y|years?|am|pm)(?![a-z]))?/gi;
const WEEKDAYS = /\b(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?s?\b/gi;
const nothingBut = (re) => (v) => v.replace(re, '').replace(/[\s,]+/g, '') === '';
const HARMLESS = [
    [/(?:^|[-_])colou?r\d?$|^hex$/, (v) => /^(?:#?[0-9a-f]{3,8}|[a-z]{3,20})$/i.test(v)],
    [/^(?:duration|time|interval)$/, nothingBut(LENGTH_OF_TIME)],
    [/^days?$/, nothingBut(WEEKDAYS)],
    [/(?:^|[-_])id$/, (v) => /^\d{1,22}$/.test(v)],
    [/^emoji$/, (v) => /^(?:<a?:\w{1,32}:\d{15,22}>|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F\u20E3]{1,24})$/u.test(v)],
];
const harmless = (name, value) => value.length <= 60 && HARMLESS.some(([re, fits]) => re.test(name) && fits(value));

const clip = (s, n = 80) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The words for one option.
 * @param {object} def    its definition: { name, type, choices?, autocomplete? }
 * @param {*} value       what was given: a text, a number, true or false, or for people, channels and roles their name
 * @returns {string|null} null: there, but not to be shown
 */
export function optionText(def, value) {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    const choice = def.choices?.find((c) => String(c.value) === text);
    if (choice) return clip(String(choice.name));
    switch (def.type) {
        case T.BOOLEAN: return text === 'true' ? 'on' : 'off';
        case T.INTEGER: case T.NUMBER: return /^-?[\d.]{1,20}$/.test(text) ? text : null;
        case T.USER: case T.CHANNEL: case T.ROLE: case T.MENTIONABLE: return text ? clip(text) : null;
        case T.FILE: return 'a file';
        // Autocomplete picks from the server's own lists, but takes any text: a long one was written, not picked.
        default: return harmless(def.name, text) || (def.autocomplete && text.length <= 60 && !/:\/\//.test(text)) ? clip(text) : null;
    }
}

/** The options of a stored row (metadata.options) as lines: "channel: #off-topic". */
export function describeOptions(action, options) {
    return (Array.isArray(options) ? options : []).flatMap((o) => {
        if (!o?.name) return [];
        if (typeof o.says === 'string') return [`${o.name}: ${o.says}`];
        if (o.hidden) return [`${o.name}: ${NOT_SHOWN}`];
        // Older rows hold the raw value, or none where the "option" was the second word of the command.
        if (o.value === undefined || o.value === null) return [];
        const says = typeof o.value === 'boolean' ? (o.value ? 'on' : 'off') : typeof o.value === 'number' ? String(o.value) : /^\d{15,22}$/.test(o.value) || harmless(o.name, String(o.value)) ? String(o.value) : null;
        return [`${o.name}: ${says ?? NOT_SHOWN}`];
    });
}

/** The command of a stored row as one types it: "/qotd post", also from a row that kept "/qotd" and "post" apart. */
export function commandOf(action, options) {
    const name = String(action || '');
    const first = Array.isArray(options) ? options[0] : null;
    const word = first?.name && first.value === undefined && first.says === undefined && !first.hidden && options.length === 1 && !name.includes(' ') ? ` ${first.name}` : '';
    return `${name || 'a command'}${word}`;
}
