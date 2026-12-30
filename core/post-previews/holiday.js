/*
 * A holiday (`id`: its short name) on the Holiday countdowns page: the post on the day, and the pinned countdown.
 */
import pool from '../../utils/db.js';
import { getGuildTimezone, getLocalDateParts } from '../../utils/guild-timezone.js';
import { ANNOUNCE_LOCAL_HOUR, dayPost } from '../../jobs/holiday-day-announcer.js';
import { applyGuildHolidayConfig, buildCountdownEmbed, computeCountdown, computeGuildCountdown, formatHolidayDate, getHoliday, publicCountdownUrl } from '../holiday-manager.js';
import { zonedTimeToUtc } from '../scheduled-announcements-manager.js';
import { serverTime } from './when.js';

/** The holiday's next date as this server sees it, with the name and emoji of the form. */
async function settings({ guild, form, id }) {
    if (!getHoliday(id)) return null;
    const [[row]] = await pool.execute('SELECT * FROM holiday_countdowns WHERE guild_id = ? AND slug = ?', [guild.id, id]);
    const zone = await getGuildTimezone(guild.id);
    const here = getLocalDateParts(new Date(), zone);
    const today = Date.UTC(here.year, here.month, here.day);
    let info = await computeCountdown(id, { from: new Date(today) });
    const posted = Number(row?.last_announced_year);
    const posting = row?.enabled && row.announce_on_day && row.announce_channel_id;   // else it is switched on now, and its hour today is over
    if (info.isToday && (here.hour >= 23 || posted >= info.year || (!posting && here.hour >= ANNOUNCE_LOCAL_HOUR))) info = await computeCountdown(id, { from: new Date(today + 86_400_000) });   // today's is out
    const shown = applyGuildHolidayConfig(info, { enabled: row ? row.enabled : null, label_override: form.text('label', row?.label_override, 80), emoji_override: form.text('emoji', row?.emoji_override, 24) });
    return {
        zone, info: { ...shown, enabled: form.on('enabled', row ? row.enabled : applyGuildHolidayConfig(info, null).enabled) },
        day: form.on('day', !!(row?.announce_on_day && row.announce_channel_id)),
        channelId: form.id('channel_id', row?.announce_channel_id), mention_role_id: form.id('role_id', row?.mention_role_id),
    };
}

/** The post on the day. */
export default {
    settings,
    channel: (s) => s.channelId,
    async next(s, { guild, now }) {
        const missing = [...(s.info.enabled ? [] : ['switch the holiday on']), ...(s.day ? [] : ['switch on "Post on the day"'])];
        if (missing.length) return { missing };
        const d = s.info.nextDate;
        const at = zonedTimeToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), ANNOUNCE_LOCAL_HOUR, 0, s.zone);
        return at <= now ? 'within 15 minutes' : serverTime(guild.id, at);
    },
    build: async (s) => ({ message: dayPost(s.info, s.mention_role_id), from: `the next date, ${formatHolidayDate(s.info.nextDate)}` }),
};

/** The countdown in a channel, which is pinned and edits itself. */
export const countdown = {
    word: 'Next',
    // Counted as the pinned message counts: from the UTC day, and on the day itself until it is over.
    async settings({ guild, form, id }) {
        if (!getHoliday(id)) return null;
        const saved = await computeGuildCountdown(guild.id, id);
        const info = { ...saved, label: form.text('label', saved.label, 80) ?? getHoliday(id).label, emoji: form.text('emoji', saved.emoji, 24) ?? getHoliday(id).emoji, enabled: form.on('enabled', saved.enabled) };
        return { info, channelId: form.id('pin_channel_id') };
    },
    channel: (s) => s.channelId,
    next: async (s) => (s.info.enabled ? 'when you pin it; after that the bot keeps the days up to date' : { missing: ['switch the holiday on'] }),
    build: async (s) => ({ message: { embeds: [buildCountdownEmbed(s.info, { linkUrl: publicCountdownUrl(s.info.slug) })] }, from: 'today\'s date' }),
};
