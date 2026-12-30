/*
 * What becomes of a go-live post when the stream ends ("When a stream ends" on the Streamers page): it is changed, kept or deleted.
 */
import pool from '../../utils/db.js';
import { streamEndedPost } from '../../utils/announcer.js';
import { getEndedStreamVod } from '../stream-end-vod.js';
import goLive, { lastStream, liveDataOf, madeFrom } from './go-live.js';
import { formOf } from './form.js';
import { fromSite } from './outside.js';

export default {
    async settings({ guild, form }) {
        const [[server]] = await pool.execute('SELECT announcement_channel_id, default_edit_on_end, default_delete_on_end FROM guilds WHERE guild_id = ?', [guild.id]);
        const edit = form.on('edit', server?.default_edit_on_end);
        return { guildId: guild.id, channelId: server?.announcement_channel_id ?? null, edit, keep: !edit && form.on('keep', server ? !server.default_delete_on_end : false), row: await lastStream(guild.id) };
    },

    word: 'Next one',
    channel: (s) => s.channelId,
    next: async (s, ctx) => {
        const start = await goLive.next(await goLive.settings({ guild: ctx.guild, form: formOf(), id: null }), ctx);
        return start.missing ? start : 'when the next stream ends';
    },

    async build(s, ctx) {
        if (!s.edit && !s.keep) return { nothing: 'The go-live post is deleted when the stream ends, so nothing stays in the channel.' };
        if (s.keep) return { ...await goLive.build(await goLive.settings({ guild: ctx.guild, form: formOf(), id: null }), ctx) };
        const { platform = 'twitch', username = 'SampleStreamer' } = s.row ?? {};
        const { live, url } = s.row ? liveDataOf(s.row) : {};
        const vod = s.row ? await fromSite(`vod:${platform}:${username}`, () => getEndedStreamVod(platform, username, { startedAt: s.row.stream_start })) : null;
        const { embed, offlineFile } = await streamEndedPost({ guildId: s.guildId, channelId: s.channelId, username, platform, vod, url, game: s.row?.game });
        return { message: { embeds: [embed], ...(offlineFile ? { files: [offlineFile] } : {}) }, ...madeFrom(s.row, live) };
    },
};
