/*
 * Event schedules: the timetable of this week as the bot draws it, with the events there are.
 */
import pool from '../../utils/db.js';
import { getGuildTimezone } from '../../utils/guild-timezone.js';
import EventScheduleManager from '../event-schedule-manager.js';

/** Two made-up events of this week, for a server without any. */
function exampleEvents(now) {
    const event = (title, hours) => ({ title, start_time: now, end_time: new Date(now.getTime() + hours * 3_600_000), all_day: 0, source: 'manual', category_id: null });
    return [event('Example evening', 3), event('Another example', 1)];
}

export default {
    needs: ['AttachFiles'],
    word: 'Next change',
    async settings({ guild, form }) {
        const [[saved]] = await pool.execute('SELECT * FROM event_schedule_config WHERE guild_id = ?', [guild.id]);
        const [events] = await pool.execute('SELECT * FROM event_schedule_events WHERE guild_id = ?', [guild.id]);
        const [categories] = await pool.execute('SELECT * FROM event_schedule_categories WHERE guild_id = ? ORDER BY sort_order', [guild.id]);
        const mode = form.one('mode', saved?.mode ?? 'combined', ['combined', 'per_user']);
        const owner = mode === 'per_user' ? events[0]?.user_id ?? null : null;   // one post per member: the first of them
        return {
            events: owner ? events.filter((e) => e.user_id === owner) : events, categories, owner, mode, on: form.on('is_enabled', saved?.is_enabled), channelId: form.id('channel_id', saved?.channel_id),
            config: { guild_id: guild.id, mode, title: form.text('title', saved?.title, 100), custom_message: form.text('custom_message', saved?.custom_message, 2000), channel_id: null, tz: await getGuildTimezone(guild.id) },
        };
    },
    channel: (s) => s.channelId,
    next: async (s) => (!s.on ? { missing: ['switch it on'] } : !s.events.length ? { missing: ['add an event'] } : `at once when you save here, and about 15 minutes after a member adds or changes an event. ${s.mode === 'per_user' ? 'Each member has one post, which is changed' : 'It is always the same post, which is changed'}`),
    async build(s, { now, user }) {
        const manager = new EventScheduleManager(null, { db: pool });
        let { model } = await manager.buildModel(s.config, s.events, s.categories);
        const real = !!model || s.events.length > 0;
        if (!real) ({ model } = await manager.buildModel(s.config, exampleEvents(now), s.categories));
        const message = await manager.boardPost(s.config, s.owner ?? (s.mode === 'per_user' ? user.id : null), model);
        return { message, ...(real ? { from: s.owner ? 'the events of the first member; there is one post for each' : 'your events of this week' } : { example: 'there is no event yet, so these two are made up' }) };
    },
};
