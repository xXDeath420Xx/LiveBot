/*
 * Counter channels (2026-12-29): a channel whose name a bot changes every few minutes to show a number, a time or a
 * status ("Members: 1,204", "Time UTC: 5:36pm", "🟢 Server"). In two weeks they made 83 of every 100 channel changes in the
 * Action log and buried the rest. core/log-manager.js does not log such a rename when a bot made it, unless the server
 * asks for it on the Logging page ("Also log counter channels"). A rename by a person is always logged, "room 1" to
 * "room 2" too. scripts/clean-counter-logs.mjs uses the same rule for the rows from before.
 */

const DAYS = '(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?';
const MONTHS = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const word = (names) => new RegExp(`(?<![\\p{L}\\p{N}])${names}(?![\\p{L}])`, 'giu');
const [DAY, MONTH] = [word(DAYS), word(MONTHS)];
// Signs of a state, one of which stands for the other. Decoration is none: "Lounge" to "💬 Lounge" is a rename like any other.
const LIGHTS = /[🟢🔴🟡🟠🔵🟣🟤⚪⚫⭕⛔🚫✅❌☑✔✖🔔🔕🔒🔓🔊🔇🌙🌞☀💤📈📉🔺🔻⬆⬇▲▼↗↘]|[\u{1F550}-\u{1F567}]/gu;

/** The name with # for every number, time, day or month and @ for every sign, so that two names of one counter come out the same. */
function shape(name) {
    return String(name).normalize('NFC')
        .replace(/[\uFE0F\u20E3]/g, '')                               // 1️⃣ is a 1
        .replace(DAY, '#').replace(MONTH, '#')
        .replace(/\p{Nd}+(?:st|nd|rd|th)(?![\p{L}])/giu, '#').replace(/\p{Nd}+/gu, '#')
        .replace(/(?<=#\s?)[ap]\.?m\b\.?/giu, '#')                     // 5:36pm
        .replace(/#(?:[.,:'’\s]?#)+/gu, '#')                           // 1,204 and 5:36 and 12.5
        .replace(/(?<=#)[km]\b/giu, '').replace(/(?<![\p{L}\p{N}])[+\-−](?=#)/gu, '')   // 1.2k, +5
        .replace(LIGHTS, '@');
}
/** The same letters and numbers, whatever the font or the capitals: "𝟒𝟐𝟎" is "420". */
const plain = (name) => String(name).normalize('NFKC').toLowerCase();

/** Did nothing but numbers, times or on/off signs change between these two names? */
export function onlyCounterChanged(before, after) {
    if (!before || !after || plain(before) === plain(after)) return false;
    const now = shape(after);
    return /[#@]/.test(now) && shape(before) === now;
}
