/*
 * A Twitch schedule a server keeps posted (`id`: the sync), with what the streamer has planned now. The form is the sync's edit dialog or its
 * "look" (both on the Twitch schedules tab); what the other one sets is taken as it is saved.
 */
import pool from '../../utils/db.js';
import { getPlannedStreams } from '../../utils/platforms/twitch-api.js';
import { getGuildTimezone } from '../../utils/guild-timezone.js';
import { loadCustomDays, mergeSegments } from '../schedule-calendar.js';
import { layoutsOf } from '../schedule-own-poster.js';
import TwitchScheduleManager from '../twitch-schedule-manager.js';
import { fromSite } from './outside.js';
import { serverTime, span } from './when.js';

const LAYOUTS = ['month', 'overlay', 'rows', 'poster', 'calendar'];
const WEEK_MS = 7 * 86_400_000;

/** Three made-up evenings of the coming week, for a streamer who has planned nothing. */
function exampleWeek(now) {
    return [1, 3, 5].map((days, i) => {
        const start = new Date(now.getTime() + days * 86_400_000);
        start.setUTCMinutes(0, 0, 0);
        return { id: `example-${i}`, title: ['Example stream', 'Another example', 'Weekend example'][i], start_time: start.toISOString(), end_time: new Date(start.getTime() + 3 * 3_600_000).toISOString(), category: { id: '1', name: 'Just Chatting' } };
    });
}

export default {
    needs: ['AttachFiles'],

    async settings({ guild, form, id }) {
        const [[row]] = await pool.execute(
            `SELECT tss.*, s.platform_user_id, s.username, s.profile_image_url
               FROM twitch_schedule_sync_config tss JOIN streamers s ON s.streamer_id = tss.streamer_id
              WHERE tss.id = ? AND tss.guild_id = ?`, [id, guild.id]);
        if (!row) return null;
        const art = { background_mode: form.one('background_mode', row.background_mode, ['default', 'upload', 'style', 'prompt']), background_url: form.text('background_url', row.background_url, 1000), background_prompt: form.text('background_prompt', row.background_prompt, 400) };
        // Artwork is kept for the picture and the words it was made from.
        const same = Object.entries(art).every(([key, value]) => (value ?? '') === (row[key] ?? ''));
        return {
            ...row, ...art, background_cache_url: same ? row.background_cache_url : null, forShow: true,
            layout: row.layout === 'exact' ? 'exact' : form.one('layout', row.layout || 'month', layoutsOf(row, LAYOUTS)),
            view_mode: form.one('view_mode', row.view_mode, ['monthly', 'weekly']),
            background_rotation: form.one('background_rotation', row.background_rotation, ['fixed', 'shuffle', 'random']),
            accent_color: form.text('accent_color', row.accent_color, 7), card_title: form.text('card_title', row.card_title, 80), card_footer: form.text('card_footer', row.card_footer, 200),
            channelId: form.id('channelId', row.discord_channel_id), mention_role_id: form.id('mentionRoleId', row.mention_role_id), custom_message: form.text('customMessage', row.custom_message, 200),
            on: form.on('isEnabled', row.is_enabled), weekly: form.on('weeklyRefresh', row.weekly_refresh), minutes: form.number('syncIntervalMinutes', row.sync_interval_minutes || 360, 15, 10080),
        };
    },

    channel: (s) => s.channelId,

    async next(s, { guild, now }) {
        if (!s.on) return { missing: [s.paused_reason === 'channel_deleted' ? 'its channel was deleted, choose another one and switch it on' : 'it is switched off'] };
        const changes = s.schedule_source === 'custom' ? 'you change the calendar' : `${s.username} changes the schedule on Twitch`;
        const weekly = s.weekly && s.last_weekly_refresh ? new Date(s.last_weekly_refresh).getTime() + WEEK_MS : 0;
        if (weekly > now) return `${await serverTime(guild.id, weekly)}, and the post is changed when ${changes}`;
        return `when ${changes}, looked at every ${span(s.minutes)}`;
    },

    async build(s, { now }) {
        const source = s.schedule_source || 'twitch';
        const days = source === 'twitch' ? new Map() : await loadCustomDays(s.id);
        const account = /^\d+$/.test(s.platform_user_id ?? '') ? s.platform_user_id : null;
        const planned = source !== 'custom' && account ? await fromSite(`schedule:${account}`, () => getPlannedStreams(account)) : null;
        const twitch = (planned?.segments ?? []).filter((x) => !x.canceled_until);
        let segments = source === 'twitch' ? twitch : mergeSegments(source, twitch, days, await getGuildTimezone(s.guild_id));
        const real = segments.length > 0 || days.size > 0;
        if (!real) segments = exampleWeek(now);
        const out = {};
        const post = await new TwitchScheduleManager(null).buildPost({ ...s, _customDays: days }, { segments }, real ? (planned?.segments ?? []).filter((x) => x.canceled_until) : [], out);
        if (post.image) post.embed.setImage(`attachment://${post.filename}`);
        return {
            message: { content: post.content, embeds: [post.embed], ...(post.image ? { files: [{ attachment: post.image, name: post.filename, description: post.altText }] } : {}) },
            picture: 'The picture of the schedule',
            ...(real ? { from: source === 'custom' ? 'your calendar' : `what ${s.username} has planned` }
                : { example: planned || source === 'custom' ? `${s.username} has nothing planned, so these three streams are made up` : 'Twitch did not answer just now, so these three streams are made up' }),
            also: out.unmade || s.layout === 'exact' ? 'The artwork behind it is made when the schedule is posted.' : null,
        };
    },

    // The real post does not go through discord.js either (writeScheduleMessage says why).
    async send(channel, m) {
        const [file] = m.files ?? [];
        const id = await new TwitchScheduleManager(channel.client).writeScheduleMessage({ channelId: channel.id, messageId: null, content: m.content, embed: m.embeds[0], image: file?.attachment, filename: file?.name, altText: file?.description, allowedMentions: m.allowedMentions, flags: m.flags });
        if (!id) throw new Error('the schedule could not be posted there');
        return { id, url: `https://discord.com/channels/${channel.guildId}/${channel.id}/${id}` };
    },
};
