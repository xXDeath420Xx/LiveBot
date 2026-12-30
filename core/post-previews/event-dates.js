/*
 * Date polls: the card in the form as it will be posted, and what the host reads under it when voting closes.
 */
import { cleanPoll, closingPost, pollPost } from '../event-date-polls.js';
import { serverTime } from './when.js';

const DAY_MS = 86_400_000;

export default {
    async settings({ form }) {
        const input = Object.fromEntries(['title', 'dates', 'closes', 'timezone', 'note', 'ping_role_id'].map((key) => [key, form.text(key, null, 4000) ?? '']));
        return { input, channelId: form.id('channel_id') };
    },
    channel: (s) => s.channelId,
    async next(s, { guild, now }) {
        if (!s.channelId) return { missing: [] };   // which is said for every feature
        const { poll, error } = cleanPoll({ ...s.input, channel_id: s.channelId }, { now: now.getTime() });
        if (error) return { missing: [error.charAt(0).toLowerCase() + error.slice(1).replace(/\.$/, '')] };
        return `when you choose "Post poll", then the best dates for the host when voting closes, ${await serverTime(guild.id, poll.closes_at, now)}`;
    },
    async build(s, { guild, user, now }) {
        const made = [s.input.title ? null : 'the title', s.input.dates.trim() ? null : 'the dates', 'the vote in the second message'].filter(Boolean);
        const { poll, error } = cleanPoll({
            ...s.input, channel_id: s.channelId ?? guild.id, title: s.input.title || 'Movie night',
            dates: s.input.dates.trim() || [1, 2, 3].map((days) => `<t:${Math.floor((now.getTime() + days * DAY_MS) / 1000)}>`),
        }, { now: now.getTime() });
        if (error) return { nothing: error };
        const row = { id: 0, guild_id: guild.id, host_id: user.id, message_id: null, stopped_at: null, closed_at: null, cancelled: 0, ...poll };
        return {
            message: await pollPost(row, guild, { votes: [], now: now.getTime() }),
            more: [closingPost(row, [{ id: user.id, place: 1, can: 1 }], { now: now.getTime() })],
            example: `${made.join(', ').replace(/, ([^,]+)$/, ' and $1')} ${made.length > 1 ? 'are' : 'is'} made up`,
            also: 'The second message comes when voting closes.',
        };
    },
};
