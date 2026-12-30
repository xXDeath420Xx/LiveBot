/*
 * The next question of a Question of the Day channel (core/qotd-poster.js), with the settings as they stand in its form.
 */
import { channelRow, listOf, qotdEnabledFor, startsAnew } from '../qotd-channels.js';
import { nextQuestion, questionMessage } from '../qotd-poster.js';
import { nextPostAt, normaliseTime, parseDays, whenText, zoneName } from '../qotd-schedule.js';
import { getGuildTimezone } from '../../utils/guild-timezone.js';

/** A number of the form, null for an empty box or something else. */
function whole(form, key, saved) {
    if (!form.has(key)) return saved;
    const n = Math.trunc(Number(form.raw(key)));
    return n > 0 ? n : null;
}
const FROM = { queue: 'the first question in the queue', deck: 'the next question of its deck', library: 'the next question of the library' };

export default {
    async settings({ guild, form, id }) {
        const row = await channelRow(guild.id, id);
        if (!row) return null;
        const days = form.has('schedule_days') ? parseDays(form.raw('schedule_days')) : parseDays(row.schedule_days);
        const shown = {
            ...row,
            enabled: form.on('enabled', row.enabled) ? 1 : 0,
            schedule_type: form.one('schedule_type', row.schedule_type, ['daily', 'weekly', 'custom']),
            schedule_days: JSON.stringify(days),
            schedule_time: normaliseTime(form.text('schedule_time')) ?? row.schedule_time,
            custom_interval_minutes: whole(form, 'custom_interval_minutes', row.custom_interval_minutes),
            timezone: form.text('timezone', row.timezone),
            source_mode: form.one('source_mode', row.source_mode, ['library', 'deck', 'mixed']),
            active_deck_id: whole(form, 'active_deck_id', row.active_deck_id),
            mode: form.one('mode', row.mode, ['random', 'sequential']),
            post_format: form.one('post_format', row.post_format, ['question', 'poll', 'mixed']),
            poll_duration_hours: form.number('poll_duration_hours', row.poll_duration_hours, 1, 768),
            poll_multiselect: form.on('poll_multiselect', row.poll_multiselect),
            theme_blocklist: form.has('theme_blocklist') ? JSON.stringify(listOf(form.raw('theme_blocklist'))) : row.theme_blocklist,
            embed_title: form.text('embed_title', row.embed_title, 255),
            embed_description: form.text('embed_description', row.embed_description, 2048),
            embed_color: form.has('embed_color') ? /^#[0-9a-f]{6}$/i.exec(form.text('embed_color') ?? '')?.[0] ?? null : row.embed_color,
            ping_role_ids: JSON.stringify(form.ids('ping_role_ids', listOf(row.ping_role_ids))),
        };
        return startsAnew(row, shown) ? { ...shown, schedule_set_at: new Date() } : shown;   // as saving would
    },

    channel: (s) => s.channel_id,

    async next(s, { guild, now }) {
        const missing = [];
        if (!(await qotdEnabledFor(guild.id))) missing.push('switch Question of the Day on at the top of this page');
        if (!s.enabled) missing.push('switch the channel on');
        if (s.schedule_type === 'weekly' && !parseDays(s.schedule_days).length) missing.push('choose a day');
        if (s.schedule_type === 'custom' && !s.custom_interval_minutes) missing.push('say after how many minutes');
        const question = await nextQuestion(s);
        if (question.missing) missing.push(question.missing);
        const at = missing.length ? null : nextPostAt(s, now);
        if (!at) return { missing };
        return `${whenText(at, s.timezone, now)}${s.schedule_type !== 'custom' && s.timezone !== await getGuildTimezone(guild.id) ? ` (${zoneName(s.timezone)})` : ''}`;
    },

    async build(s, { now }) {
        const question = await nextQuestion(s, { at: nextPostAt(s, now) ?? now });
        if (question.missing) return { nothing: `There is no question to show: ${question.missing}.` };
        return { message: questionMessage(s, question), from: FROM[question.from] };
    },
};
