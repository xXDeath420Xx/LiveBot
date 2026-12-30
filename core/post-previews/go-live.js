/*
 * The go-live post on the Streamers page: the server's defaults, or with an `id` (a subscription) what one streamer has set differently.
 * Shown with the last stream of that streamer, or of whoever of the server's streamers was live last (stream_uptime).
 */
import pool from '../../utils/db.js';
import { goLivePost, postedAs } from '../../utils/announcer.js';
import { SAMPLE_VARS } from '../../utils/announce-template.js';
import { channelUrl } from '../../utils/channel-url.js';
import { applyAutoTrackPings, loadAutoTrackPings } from '../auto-track-ping.js';
import { tellMeRow, tellMeSwitch } from '../go-live-pings.js';
import { missingPermissions } from '../bot-permissions.js';
import { linkedUserSql } from '../streamer-links.js';
import { ON_LIST_SQL } from '../streamer-departure.js';
import { dayOf } from './when.js';

const LIVE_MS = 15 * 60_000;   // a stream seen this recently is still on
const EXAMPLE = { platform: 'twitch', username: SAMPLE_VARS.username, title: SAMPLE_VARS.title, game: SAMPLE_VARS.game, peak_viewers: 123 };

/** The server's streamer who was live last, or the one streamer of `id`, with that stream. `channelId`: only of those announced there. */
export async function lastStream(guildId, id = null, channelId = null) {
    const [rows] = await pool.execute(
        `SELECT sub.*, sub.announcement_channel_id AS explicit_channel_id, s.platform, s.username, s.profile_image_url, ${await linkedUserSql('sub', 's')} AS discord_user_id,
                u.title, u.game, u.peak_viewers, u.stream_start, u.stream_end, u.last_seen_at
           FROM subscriptions sub
           JOIN streamers s ON s.streamer_id = sub.streamer_id
           LEFT JOIN stream_uptime u ON u.streamer_id = sub.streamer_id
          WHERE sub.guild_id = ? AND ${id ? 'sub.subscription_id = ?' : `sub.paused = 0 AND ${ON_LIST_SQL}`}${channelId ? ' AND sub.announcement_channel_id = ?' : ''}
          ORDER BY u.stream_start DESC LIMIT 1`, [guildId, id, channelId].filter(Boolean));
    return rows[0] ?? null;
}

/** That stream as the stream check describes one that is live. */
export function liveDataOf(row) {
    const live = !row.stream_end && row.last_seen_at && Date.now() - new Date(row.last_seen_at).getTime() < LIVE_MS;
    return {
        live, platform: row.platform, username: row.username, url: channelUrl(row.platform, row.username) ?? undefined,
        title: row.title, game: row.game, viewerCount: row.peak_viewers, startedAt: row.stream_start ?? null, profileImageUrl: row.profile_image_url || null,
        thumbnailUrl: live && row.platform === 'twitch' ? `https://static-cdn.jtvnw.net/previews-ttv/live_user_${row.username.toLowerCase()}-{width}x{height}.jpg` : null,
    };
}

/** What it was made from, for the note above it. */
export function madeFrom(row, live) {
    if (!row?.stream_start) return { example: row ? `${row.username} has not been live yet, so the title and the game are made up` : 'there is no streamer on the list yet, so all of it is made up' };
    return { from: live ? `the stream of ${row.username} that is on now` : `the last stream of ${row.username}, ${dayOf(row.stream_start)}` };
}

export default {
    needs: [],

    async settings({ guild, form, id }) {
        const [[server]] = await pool.execute('SELECT announcement_channel_id, use_webhook_persona, announcement_message FROM guilds WHERE guild_id = ?', [guild.id]);
        const row = await lastStream(guild.id, id);
        if (id && !row) return null;
        const own = id ? row : {};
        if (id) applyAutoTrackPings([own], await loadAutoTrackPings(pool, [guild.id]));
        const persona = form.has('post_as_streamer') ? form.one('post_as_streamer', '', ['0', '1']) : own.post_as_streamer;
        return {
            id, row, paused: !!own.paused,
            // For one streamer an empty choice is "Server default"; in the defaults themselves it is "None".
            channelId: id ? form.id('announcement_channel_id', own.announcement_channel_id) ?? server?.announcement_channel_id ?? null : form.id('announcement_channel_id', server?.announcement_channel_id),
            server: {
                use_webhook_persona: (id ? server?.use_webhook_persona : form.on('use_webhook_persona', server?.use_webhook_persona)) ? 1 : 0,
                announcement_message: id ? server?.announcement_message : form.text('announcement_message', server?.announcement_message),
            },
            sub: {
                guild_id: guild.id, streamer_id: own.streamer_id ?? null, discord_user_id: row?.discord_user_id ?? null,
                custom_message: id ? form.text('custom_message', own.custom_message) : null,
                ping_role_id: id ? form.id('ping_role_id', own.ping_role_id, ['everyone']) : null,
                post_as_streamer: persona === '' || persona == null ? null : Number(persona),
                override_nickname: id ? form.text('override_nickname', own.override_nickname, 80) : null,
                override_avatar_url: id ? form.text('override_avatar_url', own.override_avatar_url, 500) : null,
            },
        };
    },

    channel: (s) => s.channelId,

    async next(s) {
        if (s.id) return s.paused ? { missing: ['this streamer is paused'] } : `when ${s.row.username} goes live`;
        const [[{ n }]] = await pool.execute(`SELECT COUNT(DISTINCT sub.streamer_id) AS n FROM subscriptions sub WHERE sub.guild_id = ? AND sub.paused = 0 AND ${ON_LIST_SQL}`, [s.sub.guild_id]);
        if (!n) return { missing: ['add a streamer'] };
        return Number(n) === 1 ? `when ${s.row.username} goes live` : `when one of your ${n} streamers goes live`;
    },

    async build(s, { guild }) {
        const { live, ...liveData } = liveDataOf(s.row?.stream_start ? s.row : { ...EXAMPLE, ...(s.row && { platform: s.row.platform, username: s.row.username, profile_image_url: s.row.profile_image_url }) });
        const { embed, avatarFile, content } = await goLivePost({ liveData, subContext: s.sub, guildSettings: s.server, channelId: s.channelId });
        const as = await postedAs(guild.client, { liveData, subContext: s.sub, guildSettings: s.server });
        // Another name takes a webhook. Where the bot may not use one, it posts under its own.
        const webhook = (as.useWebhookPersona || as.hasCustomAvatar) && !missingPermissions(guild.members.me, guild.channels.cache.get(s.channelId), ['ManageWebhooks']).length;
        const components = await tellMeSwitch(guild.id) ? [tellMeRow(s.row?.streamer_id ?? 0)] : [];   // a test has it switched off
        const ping = s.sub.ping_role_id === 'everyone' ? '@everyone' : s.sub.ping_role_id ? `<@&${s.sub.ping_role_id}>` : null;
        return {
            messages: [...(ping ? [{ content: ping }] : []), { content: content || undefined, embeds: [embed], components, ...(avatarFile ? { files: [avatarFile] } : {}) }],
            as: webhook ? { username: as.finalNickname, avatarURL: as.finalAvatarURL } : null,
            picture: 'The picture of the stream', ...madeFrom(s.row, live), also: webhook ? 'A test comes under the bot\'s own name.' : null,
        };
    },
};
