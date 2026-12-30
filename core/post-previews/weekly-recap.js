/*
 * The weekly recap with this server's own numbers: the last seven days, as they would be posted now.
 */
import pool from '../../utils/db.js';
import { WEEK_MS } from '../recap-schedule.js';
import { buildRecap, nextRecap } from '../weekly-recap-manager.js';
import { remember } from './outside.js';
import { serverTime } from './when.js';

export default {
    async settings({ guild, form }) {
        const [[saved]] = await pool.execute('SELECT enabled, channel_id, day_of_week, hour, last_posted_at FROM weekly_recap_config WHERE guild_id = ?', [guild.id]);
        return {
            on: form.on('enabled', saved?.enabled), channelId: form.id('channel_id', saved?.channel_id),
            config: { day_of_week: form.number('day_of_week', saved?.day_of_week ?? 1, 0, 6), hour: form.number('hour', saved?.hour ?? 9, 0, 23), last_posted_at: saved?.last_posted_at ?? null },
        };
    },
    channel: (s) => s.channelId,
    next: async (s, { guild, now }) => (s.on ? serverTime(guild.id, (await nextRecap(guild.id, s.config)).at, now) : { missing: ['switch the recap on'] }),
    async build(s, { guild, now }) {
        const embed = await remember(`recap:${guild.id}`, () => buildRecap(guild.id, new Date(now.getTime() - WEEK_MS), now, { sentence: false }));   // the numbers do not depend on the form
        if (!embed) return { nothing: 'There is nothing to report for the last seven days. A week like that is skipped.' };
        return { message: { embeds: [embed] }, from: 'the last seven days', also: 'The weekly post can end with a sentence about the week.' };
    },
};
