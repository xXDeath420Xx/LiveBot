import './fixtures/test-log-dir.js';
import { inServers } from './fixtures/in-servers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { TikTokLiveConnection } from 'tiktok-live-connector';
import pool from '../utils/db.js';
import { updateAnnouncement } from '../utils/announcer.js';
import * as youtube from '../utils/platforms/youtube.js';
import * as tiktok from '../utils/platforms/tiktok.js';
import { invalidateStreamEndDefaults, streamEndForNew } from '../core/stream-end-defaults.js';

/*
 * What a go-live post says when a platform leaves something out (no "Viewers: NaN", no title under "Playing", TikTok's
 * picture), and what a newly added streamer's post does when the stream ends, however the streamer was added.
 */
const G = '100000000000000001', CH = '200000000000000001';

async function post(liveData, custom_message = null) {
    const sent = [];
    const channel = { id: CH, send: async (m) => { sent.push(m); return { id: '300000000000000001' }; } };
    const client = inServers({ user: { id: '400000000000000001', displayAvatarURL: () => 'https://example.com/a.png' }, channels: { cache: new Map([[CH, channel]]), fetch: async () => channel } });
    const real = pool.execute;
    pool.execute = async () => [[]];
    try { await updateAnnouncement(client, { guild_id: G, streamer_id: 1, username: 'streamer', post_as_streamer: 0, custom_message }, { username: 'streamer', url: 'https://example.com/live', ...liveData }, null, {}, null, null, CH); } finally { pool.execute = real; }
    const embed = sent[0].embeds[0].toJSON();
    return { fields: Object.fromEntries((embed.fields || []).map((f) => [f.name, f.value])), image: embed.image?.url, content: sent[0].content };
}

test('a post has a line only for what the platform told', async () => {
    const none = await post({ platform: 'youtube', title: 'Late night', game: null, viewerCount: null }, 'Playing {game}');
    assert.deepEqual(none.fields, {});
    assert.equal(none.content, 'Playing Late night', 'YouTube has no category: {game} still gives the title');
    assert.deepEqual((await post({ platform: 'youtube', title: 'Late night', viewerCount: 'N/A' })).fields, {}, 'a word is not a number');
    assert.deepEqual((await post({ platform: 'twitch', title: 'x', game: 'Minecraft', viewerCount: 0 }, '{game}')).fields, { Playing: 'Minecraft', Viewers: '0' });
    assert.equal((await post({ platform: 'twitch', title: 'x' }, '{game}')).content, 'N/A');
});

test('TikTok\'s picture is used as it is given; other previews are asked for again every five minutes', async () => {
    assert.equal((await post({ platform: 'tiktok', title: 'x', thumbnailUrl: 'https://example.com/c.webp?x-signature=abc' })).image, 'https://example.com/c.webp?x-signature=abc');
    assert.match((await post({ platform: 'twitch', title: 'x', thumbnailUrl: 'https://example.com/{width}x{height}.jpg' })).image, /^https:\/\/example\.com\/440x248\.jpg\?t=\d+$/);
});

test('TikTok gives its picture under the name the poster reads', async () => {
    const real = { id: TikTokLiveConnection.prototype.fetchRoomId, info: TikTokLiveConnection.prototype.fetchRoomInfo };
    TikTokLiveConnection.prototype.fetchRoomId = async () => '1';
    TikTokLiveConnection.prototype.fetchRoomInfo = async () => ({ data: { status: 2, title: 'Hi', user_count: 12, create_time: 1_790_000_000, cover: { url_list: ['https://example.com/c.webp'] } } });
    try {
        const d = await tiktok.getStreamDetails('somebody');
        assert.equal(d.thumbnail_url, 'https://example.com/c.webp');
        assert.equal(d.viewer_count, 12);
    } finally { Object.assign(TikTokLiveConnection.prototype, { fetchRoomId: real.id, fetchRoomInfo: real.info }); }
});

test('YouTube without a viewer number gives none', async () => {
    const real = { fetch: globalThis.fetch, key: process.env.YOUTUBE_API_KEY };
    process.env.YOUTUBE_API_KEY = 'test';
    let viewers;
    globalThis.fetch = async (url) => {
        const id = /UC\w{22}/.exec(String(url))?.[0];
        if (String(url).includes('/videos?')) {
            const channelId = `UC${(viewers ? 'b' : 'a').repeat(22)}`;
            return { ok: true, status: 200, json: async () => ({ items: [{ id: 'LIVEVIDEO01', snippet: { channelId, title: 'Late night', liveBroadcastContent: 'live' }, liveStreamingDetails: { actualStartTime: '2026-12-01T10:00:00Z', ...(viewers ? { concurrentViewers: viewers } : {}) } }] }) };
        }
        return { ok: true, status: 200, text: async () => `<link rel="canonical" href="https://www.youtube.com/watch?v=LIVEVIDEO01">"isLive":true "channelId":"${id}" 5 watching now` };
    };
    try {
        const without = await youtube.getStreamDetails(`UC${'a'.repeat(22)}`);
        assert.deepEqual([without.title, without.viewer_count, without.game_name], ['Late night', null, null]);
        viewers = '217';
        assert.equal((await youtube.getStreamDetails(`UC${'b'.repeat(22)}`)).viewer_count, 217);
    } finally { globalThis.fetch = real.fetch; if (real.key === undefined) delete process.env.YOUTUBE_API_KEY; else process.env.YOUTUBE_API_KEY = real.key; }
});

test('"When a stream ends": a form that shows the switches decides; everything else uses the server\'s default', async () => {
    const real = pool.execute;
    const with_ = async (edit, del, body) => {
        invalidateStreamEndDefaults(G);
        pool.execute = async () => [[{ default_edit_on_end: edit, default_delete_on_end: del }]];
        try { return await streamEndForNew(G, body); } finally { pool.execute = real; }
    };
    assert.deepEqual(await with_(1, 0), { edit_on_end: 1, delete_on_end: 1 }, 'default: change the post');
    assert.deepEqual(await with_(0, 0), { edit_on_end: 0, delete_on_end: 0 }, 'default: keep it');
    assert.deepEqual(await with_(0, 1, { platform: 'kick' }), { edit_on_end: 0, delete_on_end: 1 }, 'default: delete it');
    assert.deepEqual(await with_(1, 0, { stream_end_shown: '1' }), { edit_on_end: 0, delete_on_end: 1 }, 'both switched off in the form: delete');
    assert.deepEqual(await with_(0, 1, { stream_end_shown: '1', keep_summary: 'on' }), { edit_on_end: 0, delete_on_end: 0 });
    assert.deepEqual(await with_(0, 0, { edit_on_end: 'on', keep_summary: 'on' }), { edit_on_end: 1, delete_on_end: 1 }, 'a page opened before the update');
    const server = fs.readFileSync(new URL('../dashboard/server.js', import.meta.url), 'utf8');
    for (const route of ["'/manage/:guildId/tiktok/add-creator'", "'/manage/:guildId/add-streamer'"]) {
        const body = server.slice(server.indexOf(`app.post(${route}`), server.indexOf('app.post(', server.indexOf(`app.post(${route}`) + 20));
        assert.match(body, /streamEndForNew\(guildId/, route);
    }
    assert.match(fs.readFileSync(new URL('../dashboard/views/partials/manage/add-streamer.ejs', import.meta.url), 'utf8'), /name="stream_end_shown" value="1"/);
});
