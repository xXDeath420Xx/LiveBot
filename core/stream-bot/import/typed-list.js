/*
 * Stream bot import: a list of commands somebody typed or pasted. For every bot without an export, such as Streamlabs Cloudbot, and for
 * lists kept in a text file or a sheet.
 *
 *   isTypedList(text)      does this text look like one? (a text file in the normal upload)
 *   parseTypedList(text)   → bundle (source 'list', format 'text')
 *
 * One command per line. All of these are the same command:
 *   !discord = Join us        !discord: Join us        !discord -> Join us        !discord<tab>Join us        !discord Join us
 *   !addcom !discord Join us        !commands add -ul=moderator -cd=10 !discord Join us        (lines kept to type into chat)
 * "!discord, !dc = Join us" gives it a second name. "every 20 minutes = Drink some water" is a timer. Empty lines and lines that start
 * with # are left out without a word; every other line that is neither is listed under "Not imported" with its number.
 *
 * A table works too (copied from a web page or a sheet, or a CSV), when its first line names the columns: command, message (or response,
 * reply, text) and, if there, aliases, permission, cooldown, user cooldown and enabled.
 *
 * It is read in the bot's own process, so the time must stay in proportion to the text: a list has at most LIST_MAX characters, a reply is cut
 * to REPLY_MAX before its variables are read, and no pattern here may go over the same spaces again and again.
 */
import { translateAny } from './variables.js';
import { emptyBundle, commandEntry, bang, parseCsv, num, str, REPLY_MAX } from './bot-common.js';
import { NIGHTBOT_LEVELS } from './nightbot.js';
import { templateWarnings } from '../render.js';

/** The most a list may have: over 2,000 commands with the longest message a chat takes. */
export const LIST_MAX = 1024 * 1024;

/** Who may use a command, in the words other bots use; Nightbot's own levels are among them. null: a word nobody knows. */
const LEVELS = Object.freeze({ ...NIGHTBOT_LEVELS, '': [], all: [], viewer: [], viewers: [], reg: NIGHTBOT_LEVELS.regular, regulars: NIGHTBOT_LEVELS.regular, sub: ['subscriber'], subs: ['subscriber'], subscribers: ['subscriber'],
    vips: ['vip'], mod: ['moderator'], mods: ['moderator'], moderators: ['moderator'], streamer: ['broadcaster'], broadcaster: ['broadcaster'], caster: ['broadcaster'] });
function levelOf(word) {
    const w = str(word, 40).toLowerCase();
    const roles = Object.hasOwn(LEVELS, w) ? LEVELS[w] : null;
    return { roles: roles || [], regulars: /^reg(ular)?s?$/.test(w), notes: roles ? [] : [`"${w}" is no level CertiFried knows: everyone may use it until you choose who`] };
}

const BULLET = /^(?:[-*•]\s+|\d{1,4}[.)]\s+)/;
/** The start of a line kept to type into chat: Nightbot, StreamElements, Streamlabs and Moobot add a command this way. */
const ADD = /^!(?:add(?:com|cmd|command)|newcom(?:mand)?|(?:commands?|cmd|com)\s+add)\s+/i;
const FLAG = /^-([a-z]{1,10})=("[^"]*"|\S+)\s+/i;
const NAME = '[^\\s=:|,<>]{1,50}';
const SIGN = '(?:=>|->|→|=|\\||\\t)';
/** Names with a sign after them. Without a "!" only a clear sign counts: "Note: see below" is no command. */
const SIGNED = new RegExp(`^(${NAME}(?:\\s*,\\s*!${NAME})*) *${SIGN}\\s*(.*)$`);
const COLON = new RegExp(`^(!${NAME}(?:\\s*,\\s*!${NAME})*)\\s*:\\s*(.*)$`);
const SPACED = new RegExp(`^(!${NAME})\\s+(.+)$`);
const TIMER = new RegExp(`^(?:every|timer)\\s{1,9}(\\d{1,4})\\s{0,9}(m|mins?|minutes?|h|hours?)?\\s{0,9}(?:${SIGN}|:)\\s*(.+)$`, 'i');

/** One line → null (nothing on it), { names, reply, level, cooldown }, { minutes, text } or { bad: reason }. */
function readLine(raw) {
    let line = raw.replace(/\u00a0/g, ' ').trim();
    if (!line || line.startsWith('#')) return null;
    line = line.replace(BULLET, '');
    const t = line.match(TIMER);
    if (t) return { minutes: Math.min(1440, Math.max(1, Number(t[1]) * (/^h/i.test(t[2] || '') ? 60 : 1))), text: t[3].trim() };
    const out = { level: '', cooldown: 0 };
    let m;
    if (ADD.test(line)) {
        line = line.replace(ADD, '');
        for (let f; (f = line.match(FLAG));) {
            const v = f[2].replace(/^"|"$/g, '');
            if (/^ul$/i.test(f[1])) out.level = v; else if (/^cd$/i.test(f[1])) out.cooldown = num(v, 0);
            line = line.slice(f[0].length);
        }
        m = line.match(/^(\S{1,50})\s+(.+)$/);
        if (!m) return { bad: 'There is no reply after the command' };
    } else m = line.match(SIGNED) || line.match(COLON) || line.match(SPACED);
    if (!m) return { bad: line.startsWith('!') ? 'There is no reply after the command' : 'It is not written as a command. Use a line such as !name = reply' };
    // A row copied from a table without its first line: only the cell next to the name is the reply.
    const reply = m[2].split('\t')[0].trim();
    return reply ? { ...out, names: m[1].split(',').map((n) => n.trim()), reply } : { bad: 'There is no reply after the command' };
}

const COLUMNS = Object.freeze({
    name: /^(command|name|trigger)s?$/i, reply: /^(response|message|reply|text|output)s?$/i, aliases: /^alias(es)?$/i,
    level: /^(permissions?|user ?level|access|level|role)s?$/i, cooldown: /^(global ?)?cooldown/i, userCooldown: /^user ?cooldown/i, enabled: /^(enabled|active|status)$/i,
});
/** The columns of a table with a first line that names them, as { at: { name: 0, reply: 1 … }, sign } or null. */
function tableOf(text) {
    const first = text.split(/\r?\n/).find((l) => l.trim()) || '';
    const sign = first.includes('\t') ? '\t' : first.includes(';') ? ';' : first.includes(',') ? ',' : null;
    if (!sign) return null;
    const head = parseCsv(first, sign)[0].map((c) => c.trim());
    const at = Object.fromEntries(Object.entries(COLUMNS).map(([k, re]) => [k, head.findIndex((h) => re.test(h))]));
    return at.name >= 0 && at.reply >= 0 ? { at, sign } : null;
}

export function isTypedList(text) {
    const s = String(text ?? '');
    if (s.length > LIST_MAX) return false;
    if (tableOf(s)) return true;
    const lines = s.split(/\r?\n/).map((l) => l.trim().replace(BULLET, '')).filter((l) => l && !l.startsWith('#'));
    const own = lines.filter((l) => l.startsWith('!') || TIMER.test(l)).length;
    return own > 0 && own * 2 >= lines.length;
}

/** A timer has no name of its own in a list: the first words of its message. */
const timerName = (text) => (text.length > 40 ? text.slice(0, 41).replace(/\s+\S*$/, '') : text);

/** The variables of any bot, and what CertiFried cannot fill in: its own editor says that about an unknown {name}. */
function translate(text, ctx) {
    const t = translateAny(text, ctx);
    const unknown = templateWarnings(t.text).map((w) => w.match(/^Unknown variable (\{.+\})$/)?.[1]).filter((v) => v && !t.unsupported.includes(`$${v}`));
    return { ...t, unsupported: [...new Set([...t.unsupported, ...unknown])] };
}

export function parseTypedList(text) {
    const s = String(text ?? '').replace(/^\ufeff/, '');
    const bundle = emptyBundle('list', 'text');
    const commands = new Map();   // name → { entry, counters }
    const drop = (name, reason) => bundle.dropped.push({ category: 'commands', name, reason });
    const take = (line, shown, { names, reply, level = '', cooldown = 0, userCooldown = 0, enabled = true }) => {
        const own = names.map(bang).filter(Boolean);
        const { roles, regulars, notes } = levelOf(level);
        const e = own.length ? commandEntry({ sourceId: own[0].slice(1), name: own[0], aliases: own.slice(1), reply, enabled, roles, regulars, cooldown: { global: cooldown, user: userCooldown }, notes, translate }) : null;
        if (!e) { drop(`Line ${line}: ${str(shown, 60)}`, 'Its name has a space or is empty, so it cannot be a chat command'); return; }
        if (commands.has(own[0])) { drop(`${own[0]} (line ${line})`, 'It is in the list more than once: the last one is used'); commands.delete(own[0]); }
        commands.set(own[0], e);
    };

    const table = tableOf(s);
    if (table) {
        const cell = (row, k) => (table.at[k] >= 0 ? String(row[table.at[k]] ?? '').trim() : '');
        parseCsv(s, table.sign).slice(1).forEach((row, i) => {
            const name = cell(row, 'name'), reply = cell(row, 'reply');
            if (!name && !reply) return;
            if (!reply) { drop(`Row ${i + 2}: ${str(name, 60)}`, 'It has no reply of its own. Turn on CertiFried\'s command of that name, if there is one, on the Commands page'); return; }
            take(i + 2, name, { names: [name, ...cell(row, 'aliases').split(/[,\s]+/).filter(Boolean)], reply, level: cell(row, 'level'), cooldown: num(cell(row, 'cooldown').match(/\d+/)?.[0], 0),
                userCooldown: num(cell(row, 'userCooldown').match(/\d+/)?.[0], 0), enabled: !/^(false|no|off|0|disabled|inactive)$/i.test(cell(row, 'enabled')) });
        });
    } else {
        s.split(/\r?\n/).forEach((raw, i) => {
            const r = readLine(raw);
            if (!r) return;
            if (r.bad) drop(`Line ${i + 1}: ${str(raw, 60)}`, r.bad);
            else if (r.names) take(i + 1, raw, r);
            else {
                const t = translate(r.text.slice(0, REPLY_MAX));
                if (r.text.length > REPLY_MAX) t.changes.push(`Only the first ${REPLY_MAX} characters of its message were taken over`);
                bundle.timers.push({ sourceId: `timer:${str(r.text, 120).toLowerCase()}`, name: timerName(str(r.text, 200)), enabled: true, intervalSeconds: r.minutes * 60, chatLines: 0, liveOnly: true,
                    actions: [{ type: 'chat.send', platform: 'event', text: str(t.text, REPLY_MAX) }], gaps: [], notes: [...t.changes, 'It posts only while you are live'], vars: t.unsupported });
            }
        });
    }
    for (const e of commands.values()) { bundle.commands.push(e.entry); bundle.counters.push(...e.counters); }
    return bundle;
}

export default { isTypedList, parseTypedList };
