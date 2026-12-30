/*
 * Twitch clips: a clip feed (`id`) with the newest clip its filters let through, or the feed that is being added with a made-up one.
 */
import pool from '../../utils/db.js';
import { clipPost, wantsClip } from '../../jobs/twitch-clip-checker.js';
import { clipsSince, gameNames } from '../../utils/platforms/twitch-clips.js';
import { CREATOR_FILTERS } from '../twitch-clip-feeds.js';
import { fromSite } from './outside.js';
import { dayOf } from './when.js';

const LOOK_BACK_MS = 30 * 86_400_000;

export default {
    async settings({ guild, form, id }) {
        const [[row]] = id ? await pool.execute('SELECT * FROM twitch_clip_feeds WHERE id = ? AND guild_id = ?', [id, guild.id]) : [[{ enabled: 1 }]];
        if (!row) return null;
        const typed = form.text('streamer', row.username, 100)?.replace(/^https?:\/\/(www\.)?twitch\.tv\//i, '').split(/[/?]/)[0] || null;
        return {
            ...row, name: typed, same: !!row.broadcaster_id && typed?.toLowerCase() === row.username?.toLowerCase(), channelId: form.id('channel_id', row.channel_id),
            creators_filter: form.one('creators_filter', row.creators_filter ?? 'anyone', CREATOR_FILTERS), min_views: form.number('min_views', row.min_views ?? 0, 0, 1_000_000), ping_role_id: form.id('ping_role_id', row.ping_role_id, ['everyone']),
        };
    },
    channel: (s) => s.channelId,
    next: async (s) => (!s.name ? { missing: ['name a streamer'] } : !Number(s.enabled) ? { missing: ['it is paused'] } : `when a new clip of ${s.name} appears, looked at every 10 minutes`),
    async build(s) {
        // Oldest first, as the feed reads them. Every page: Twitch sorts them by views, so the newest can be on the last one.
        const clips = s.same ? await fromSite(`clips:${s.broadcaster_id}`, () => clipsSince(s.broadcaster_id, new Date(Date.now() - LOOK_BACK_MS))) : null;
        const clip = clips?.findLast((c) => wantsClip(s, c));
        if (clip) {
            const games = await fromSite(`game:${clip.game_id}`, () => gameNames([clip.game_id]));
            return { message: clipPost(clip, games?.[clip.game_id], s.ping_role_id), from: `the newest clip of ${s.name} that fits, ${dayOf(clip.created_at)}` };
        }
        const name = s.name ?? 'pixelpal';
        const example = { title: 'An example clip', url: 'https://clips.twitch.tv/', thumbnail_url: null, created_at: new Date().toISOString(), duration: 28, view_count: Math.max(42, s.min_views), broadcaster_name: name, creator_name: s.creators_filter === 'broadcaster_only' ? name : 'a viewer' };
        return { message: clipPost(example, 'Just Chatting', s.ping_role_id), picture: 'The picture of the clip', example: clips ? `no clip of ${name} from the last 30 days fits, so this one is made up` : 'the clip is made up' };
    },
};
