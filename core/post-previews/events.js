/*
 * Event reminders: the post when a Discord event starts, and the direct message members get before it. Shown with the server's next event,
 * else its last one.
 */
import pool from '../../utils/db.js';
import { getEventConfig, reminderPayload, startPost } from '../event-reminder-manager.js';
import { dayOf, serverTime } from './when.js';

const COLUMNS = 'event_id, event_name, description, scheduled_start, channel_id, location';

async function settings({ guild, form }) {
    const saved = await getEventConfig(guild.id);
    const [[next]] = await pool.execute(`SELECT ${COLUMNS} FROM scheduled_events_config WHERE guild_id = ? AND status IN ('scheduled', 'active') AND scheduled_start > NOW() ORDER BY scheduled_start LIMIT 1`, [guild.id]);
    const [[last]] = next ? [[next]] : await pool.execute(`SELECT ${COLUMNS} FROM scheduled_events_config WHERE guild_id = ? ORDER BY scheduled_start DESC LIMIT 1`, [guild.id]);
    return {
        next: next ?? null, last: last ?? null,
        dm: form.on('dm_reminders_enabled', saved.dmEnabled), minutes: form.number('reminder_minutes', saved.leadMinutes, 5, 1440),
        announce: form.on('announce_enabled', saved.announceEnabled), channelId: form.id('announce_channel_id', saved.announceChannelId), roleId: form.id('announce_role_id', saved.announceRoleId),
    };
}

/** One that starts in so many minutes. */
const exampleEvent = (now, minutes = 0) => ({ event_id: '0', event_name: 'Example event', description: 'What the event is about.', scheduled_start: new Date(now.getTime() + minutes * 60_000), channel_id: null, location: 'In the voice channel' });
const madeFrom = (s) => (s.last ? { from: `${s.next ? 'your next event' : 'your last event'}, ${s.last.event_name}, ${dayOf(s.last.scheduled_start)}` } : { example: 'this server has had no event yet, so it is made up' });

/** The post when an event starts. */
export default {
    settings,
    channel: (s) => s.channelId,
    next: async (s, { guild }) => {
        if (!s.announce) return { missing: ['switch on "Post in a channel when an event starts"'] };
        return s.next ? `${await serverTime(guild.id, s.next.scheduled_start)}, when ${s.next.event_name} starts` : 'when a Discord event starts; none is planned at the moment';
    },
    build: async (s, { guild, now }) => ({ message: startPost(guild.id, s.last ?? exampleEvent(now), s.roleId), ...madeFrom(s) }),
};

/** The direct message to members who marked an event as Interested. */
export const reminder = {
    word: 'Next reminder',
    settings,
    next: async (s, { guild }) => {
        if (!s.dm) return { missing: ['switch on the DM reminders'] };
        const at = s.next && new Date(s.next.scheduled_start).getTime() - s.minutes * 60_000;
        return at > Date.now() ? `${await serverTime(guild.id, at)}, before ${s.next.event_name}, to everybody who marked it as Interested` : `${s.minutes} minutes before an event, to everybody who marked it as Interested`;
    },
    build: async (s, { guild, now }) => { const event = s.last ?? exampleEvent(now, s.minutes); return { message: reminderPayload(guild, event, new Date(event.scheduled_start).getTime()), ...madeFrom(s) }; },
};
