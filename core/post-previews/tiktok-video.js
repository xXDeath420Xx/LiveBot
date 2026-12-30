/*
 * TikTok videos: a creator on the TikTok page (`id`) with the last video the bot has seen, or the one that is being added with a made-up video.
 */
import pool from '../../utils/db.js';
import { videoPost, withLink } from '../../jobs/tiktok-video-checker.js';
import { dayOf } from './when.js';

const CREATOR = `SELECT sub.streamer_id, sub.announcement_channel_id, sub.video_announcement_channel_id, sub.custom_message, sub.ping_role_id, sub.tiktok_embed_video,
        sub.tiktok_vod_notifications, sub.paused, s.username, s.profile_image_url
   FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
  WHERE sub.subscription_id = ? AND sub.guild_id = ? AND s.platform = 'tiktok'`;

export default {
    async settings({ guild, form, id }) {
        const [[row]] = id ? await pool.execute(CREATOR, [id, guild.id]) : [[{ tiktok_vod_notifications: 1 }]];
        if (!row) return null;
        const live = id ? form.id('announcement_channel_id', row.announcement_channel_id) : null;
        const channelId = (id ? form.id('video_announcement_channel_id', row.video_announcement_channel_id) : form.id('channel_id')) ?? live;
        return {
            ...row, name: row.username ?? (form.text('username', null, 100)?.replace(/^@/, '') || null), channelId, live_announcement_channel_id: live, video_announcement_channel_id: channelId,
            custom_message: form.text('custom_message', row.custom_message, 2000), ping_role_id: form.id(id ? 'ping_role_id' : 'mention_role_id', row.ping_role_id, ['everyone']), upload: form.on('tiktok_embed_video', row.tiktok_embed_video !== 0),
        };
    },
    channel: (s) => s.channelId,
    needs: (s) => (s.upload ? ['AttachFiles'] : []),   // without it the post fails altogether, the link does not come instead
    next: async (s) => (!s.name ? { missing: ['name a creator'] } : Number(s.paused) ? { missing: ['this creator is paused'] } : !Number(s.tiktok_vod_notifications) ? { missing: ['start the video feed'] } : `when @${s.name} posts a new video, looked at every few minutes`),
    async build(s, { test }) {
        const [[last]] = s.streamer_id ? await pool.execute('SELECT video_id, video_url, title, description, thumbnail_url, posted_at FROM tiktok_video_posts WHERE streamer_id = ? ORDER BY posted_at DESC LIMIT 1', [s.streamer_id]) : [[]];
        const name = s.name ?? 'creator';
        const video = last?.video_url ? { video_id: last.video_id, url: last.video_url, title: last.title, description: last.description, thumbnail: last.thumbnail_url }
            : { video_id: '7000000000000000000', url: `https://www.tiktok.com/@${encodeURIComponent(name)}/video/7000000000000000000`, title: 'An example video', description: 'An example video #fyp' };
        const post = videoPost(s, video, name, s.profile_image_url);
        return {
            message: s.upload && !test ? { ...post, files: [{ name: `${name}_${video.video_id}.mp4` }] } : withLink(post, video.url),
            also: s.upload ? 'The video file comes with it when Discord takes it, otherwise the link. A test always has the link.' : null,
            ...(last?.video_url ? { from: `the last video of ${name}${last.posted_at ? `, ${dayOf(last.posted_at)}` : ''}` } : { example: s.streamer_id ? `the bot has seen no video of ${name} yet, so this one is made up` : 'the video is made up' }),
        };
    },
};
