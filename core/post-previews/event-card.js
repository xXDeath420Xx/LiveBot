/*
 * Event sign-ups: the card in the form as it will be posted, with the reminder that comes under it. A saved event has everybody on it who answered.
 */
import pool from '../../utils/db.js';
import { cleanEvent, eventPost, reminderPost } from '../event-cards.js';
import { serverTime } from './when.js';

const FIELDS = ['title', 'start', 'timezone', 'note', 'image_url', 'seats', 'remind_minutes', 'repeat', 'ping_role_id'];
const DAY_MS = 86_400_000;
/** "The end is missing." after "Nothing comes yet: " */
const within = (sentence) => sentence.charAt(0).toLowerCase() + sentence.slice(1).replace(/\.$/, '');

export default {
    async settings({ guild, form, id }) {
        const [[was]] = id ? await pool.execute('SELECT * FROM steam_game_nights WHERE id = ? AND guild_id = ? AND title IS NOT NULL AND closed_at IS NULL', [id, guild.id]) : [[]];
        if (id && !was) return null;
        const input = Object.fromEntries(FIELDS.map((key) => [key, form.text(key, null, 2000) ?? '']));
        return { was: was ?? null, input, channelId: form.id('channel_id', was?.channel_id) };
    },
    channel: (s) => s.channelId,
    async next(s, { guild, now }) {
        if (!s.channelId) return { missing: [] };   // which is said for every feature
        const { event, error } = cleanEvent({ ...s.input, channel_id: s.channelId }, { was: s.was, now: now.getTime() });
        if (error) return { missing: [within(error)] };
        const remindAt = event.starts_at.getTime() - (event.remind_minutes ?? 0) * 60_000;
        const later = [
            event.remind_minutes && remindAt > now ? `the reminder ${await serverTime(guild.id, remindAt, now)}` : null,
            event.repeat_rule ? 'the card for the next time, an hour after the start' : null,
        ].filter(Boolean).join(', and ');
        if (s.was?.message_id) return later || 'none by itself. Saving changes the card';
        return `when you choose "${s.was ? 'Save changes' : 'Post event'}"${later ? `, then ${later}` : ''}`;
    },
    async build(s, { guild, user, now }) {
        const made = [s.input.title ? null : 'the title', s.input.start ? null : 'the start'].filter(Boolean).join(' and ');
        const { event, error } = cleanEvent({ ...s.input, channel_id: s.channelId ?? guild.id, title: s.input.title || 'Movie night', start: s.input.start || `<t:${Math.floor((now.getTime() + DAY_MS) / 1000)}>` }, { was: s.was, now: now.getTime() });
        if (error) return { nothing: error };
        const row = { id: 0, guild_id: guild.id, host_id: user.id, closed_at: null, cancelled: 0, ...s.was, ...event };
        return {
            message: await eventPost(row, guild, { answers: s.was ? null : [] }),
            more: row.remind_minutes ? [reminderPost({ ...row, starts_at: new Date(now.getTime() + row.remind_minutes * 60_000) }, [user.id])] : [],   // as it reads when it comes
            example: made ? `${made} ${made.includes(' and ') ? 'are' : 'is'} made up until you fill ${made.includes(' and ') ? 'them' : 'it'} in` : null,
            also: row.remind_minutes ? 'The reminder mentions everybody who is in; here that is you.' : null,
        };
    },
};
