/*
 * The monthly round-up on the Streamers page: the last month, or this one so far when nobody was live in the last.
 */
import { getGuildTimezone } from '../../utils/guild-timezone.js';
import { getConfig } from '../feature-config.js';
import { FEATURE, dueTimes, latestRoundup, settingsOf } from '../stream-roundup.js';
import { serverTime } from './when.js';

export default {
    async settings({ guild, form }) {
        const saved = settingsOf(await getConfig(FEATURE, guild.id));
        return { on: form.on('enabled', saved.on), channelId: form.id('channel_id', saved.channelId), hour: form.number('hour', saved.hour, 0, 23), viewers: form.on('show_viewers', saved.viewers) };
    },
    channel: (s) => s.channelId,
    next: async (s, { guild, now }) => (s.on ? serverTime(guild.id, dueTimes(now.getTime(), await getGuildTimezone(guild.id), s.hour).next, now) : { missing: ['switch it on'] }),
    async build(s, { guild, now }) {
        const { month, soFar, message } = await latestRoundup(guild, { viewers: s.viewers, now: now.getTime() });
        if (!message) return { nothing: 'Nobody you follow was live last month or this month, so there is nothing to show yet.' };
        return { message, from: soFar ? `${month} so far, because nobody was live the month before` : month };
    },
};
