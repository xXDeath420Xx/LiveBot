/*
 * The Reminders page: the reminder that is being written, and the one that says the server can be bumped again.
 */
import { clockInZone } from '../../utils/guild-timezone.js';
import { MESSAGE_MAX, WAIT, isQuiet, loadBumpReminder, reminderPayload } from '../bump-reminder.js';
import { REPEATS, delayOf, reminderPost } from '../reminder-manager.js';
import { serverTime, span } from './when.js';

/** "New channel reminder". */
export default {
    settings: async ({ form }) => ({ message: form.text('message'), delay: delayOf(form.text('when', null, 40)), repeat: REPEATS[form.text('repeat', null, 10)] ?? null, channelId: form.id('channel_id') }),
    channel: (s) => s.channelId,
    async next(s, { guild, now }) {
        const missing = [...(s.message ? [] : ['write the message']), ...(s.delay ? [] : ['say when, for example 2h'])];
        return missing.length ? { missing } : `${await serverTime(guild.id, now.getTime() + s.delay, now)}, if you save it now${s.repeat ? `, and then ${s.repeat}` : ''}`;
    },
    build: async (s, { user, now }) => ({
        message: reminderPost({ message: s.message ?? 'Team meeting in the voice channel', created_at: now }, `<@${user.id}>`),
        example: s.message ? null : 'the text is made up until you write one',
    }),
};

/** The bump reminder. Without a channel of its own it goes where the last bump was. */
export const bump = {
    word: 'Next reminder',
    async settings({ guild, form }) {
        const saved = await loadBumpReminder(guild.id, guild);
        const minutes = form.number('bump_wait', saved.wait_minutes, WAIT.min, WAIT.max);
        return {
            on: form.on('bump_enabled', saved.enabled), message: form.text('bump_message', saved.message, MESSAGE_MAX), roleId: form.id('bump_role_id', saved.role_id), minutes, timezone: saved.timezone,
            chosen: form.id('bump_channel_id', saved.channel_id), last: saved.last_bump_channel_id ?? null, quiet: [form.text('bump_quiet_from', saved.quiet_from, 5), form.text('bump_quiet_to', saved.quiet_to, 5)],
            due: saved.remind_at && saved.last_bump_at ? new Date(saved.last_bump_at).getTime() + minutes * 60_000 : null,
        };
    },
    channel: (s) => s.chosen ?? s.last,
    async next(s, { guild, now }) {
        const alone = !s.chosen;   // then there is no channel to complain about before the first bump
        if (!s.on) return { missing: ['switch it on'], alone };
        if (!s.due) return { text: `${span(s.minutes)} after somebody bumps the server on DISBOARD`, alone };
        const at = Math.max(s.due, now.getTime());
        if (isQuiet(...s.quiet, clockInZone(at, s.timezone).minutes)) return { text: `when the quiet hours end, at ${s.quiet[1]}`, alone };
        return { text: s.due > now ? await serverTime(guild.id, s.due, now) : 'within a minute', alone };
    },
    build: async (s, { guild }) => ({ message: reminderPayload({ message: s.message }, s.roleId ? guild.roles.cache.get(s.roleId) : null) }),
};
