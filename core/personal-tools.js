/*
 * A person's own reminders, for /my (commands/tools/my.js, core/personal-install.js) and the Your tools page
 * (/settings/tools, dashboard/routes/my-tools.js): one function for both.
 */
import { getUserSettings, parseWhen } from './timezone-manager.js';
import { PERSONAL, remindersOf, saveReminder } from './reminder-manager.js';

export const TOOLS_PAGE = `${(process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/$/, '')}/settings/tools`;

export const REPEATS = Object.freeze({ day: 86_400, week: 7 * 86_400 });
export const REMINDER_MAX = 4096;   // Discord's limit for the text of an embed

const PROBLEMS = {
    empty: 'Write what I should remind you of.',
    long: 'That is longer than Discord allows in one message (4,096 characters).',
    zone: 'I do not know your time zone yet, so I cannot tell when that is. Set it with `/my zone`, then try again.',
    unclear: 'I could not read that time. Write it like `2h`, `tomorrow 8pm`, `friday 18:30` or `2027-01-05 09:00`.',
    past: 'That time has already passed.',
    far: 'I can keep reminders until January 2038.',
    unreachable: 'I cannot send you a direct message, so the reminder would not reach you. Open my profile in Discord, choose Message and write me anything. '
        + 'If that does not help, allow direct messages in your Discord privacy settings. Then try again. Nothing was saved.',
};
export const problemText = (problem) => PROBLEMS[problem] || PROBLEMS.unclear;

// Discord's answers when somebody cannot be written to: direct messages closed or blocked, and no server shared with the bot.
export const CANNOT_WRITE = new Set([50007, 50278]);
const unix = (date) => Math.floor(new Date(date).getTime() / 1000);

/**
 * Set a reminder. It comes as a private message, so the first one is announced there: whoever cannot be written to hears
 * it now, not when the reminder is lost.
 * @param {object} o
 * @param {import('discord.js').User} o.user   from the main bot
 * @param {string} o.when      as the person writes it (parseWhen), read in their own time zone
 * @param {'day'|'week'} [o.repeat]
 * @param {boolean} [o.inMessages]  they are writing to the bot right now
 * @returns {Promise<{ ok: true, id: number, at: Date } | { ok: false, problem: string }>}
 */
export async function addReminder({ user, when, about, repeat = null, inMessages = false, now = new Date() }) {
    const text = String(about ?? '').trim();
    if (!text) return { ok: false, problem: 'empty' };
    if (text.length > REMINDER_MAX) return { ok: false, problem: 'long' };
    const settings = await getUserSettings(user.id);
    const { at, problem } = parseWhen(when, { zone: settings?.time_zone ?? null, now });
    if (problem) return { ok: false, problem };
    if (!inMessages && !(await remindersOf(user.id, PERSONAL)).length) {
        try {
            await user.send({ content: `Your CertiFried reminders arrive here. The first one is set for <t:${unix(at)}:F>.` });
        } catch (err) {
            if (CANNOT_WRITE.has(err?.code)) return { ok: false, problem: 'unreachable' };
            throw err;
        }
    }
    const id = await saveReminder({ userId: user.id, text, at, repeat: REPEATS[repeat] ? { interval: REPEATS[repeat] } : null });
    return { ok: true, id, at };
}

const EVERY = { 3600: 'every hour', 86400: 'every day', 604800: 'every week', 1209600: 'every two weeks', 2419200: 'every four weeks' };
export const everyText = (seconds) => (seconds ? EVERY[seconds] || 'repeats' : null);
/** One waiting reminder in a line: when, where it comes if not by private message, how often, and its text on one line. */
export function reminderLine(r, { max = 120 } = {}) {
    const text = String(r.message).replace(/\s+/g, ' ');
    const notes = [Number(r.is_dm) ? null : 'in a server channel', everyText(r.recurring_interval)].filter(Boolean);
    return `<t:${unix(r.remind_at)}:f> (<t:${unix(r.remind_at)}:R>)${notes.length ? `, ${notes.join(', ')}` : ''}: ${text.length > max ? `${text.slice(0, max - 1)}…` : text}`;
}
