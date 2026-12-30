/*
 * YouTube upload alerts (LIVE-24, 29 December 2026). YouTube's list holds the newest ten videos; when a creator deleted some, older
 * ones moved up, looked new and were posted, up to 22 months late.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
process.env.YOUTUBE_API_KEY = 'test-key';
const { default: pool } = await import('../utils/db.js');
const { default: axios } = await import('axios');
const { checkYouTubeFeedsForChannel } = await import('../core/youtube-feed.js');

const G = '100000000000000001', C = '100000000000000011', CHANNEL = 'UCabcdefghijklmnopqrstuv', DAY = 86_400_000;
const video = (n, daysAgo) => ({ contentDetails: { videoId: `video-${String(n).padStart(5, '0')}`, videoPublishedAt: new Date(Date.now() - daysAgo * DAY).toISOString() }, snippet: { title: `Video ${n}`, channelTitle: 'A channel', thumbnails: {} } });
const id = (n) => video(n, 0).contentDetails.videoId;

test('videos that move up after a deletion are not posted; a new one is, once', async () => {
    // one video a month, 30 of them; the list shows the newest ten
    let channel = Array.from({ length: 30 }, (_, i) => video(30 - i, 5 + i * 30));
    const feed = { id: 1, guild_id: G, discord_channel_id: C, youtube_channel_id: CHANNEL, channel_name: 'A channel', failed_count: 0, seen_video_ids: JSON.stringify(channel.slice(0, 10).map((v) => v.contentDetails.videoId)) };
    pool.execute = async (sql, p) => {
        if (/^\s*SELECT \* FROM youtube_feeds/.test(sql)) return [[{ ...feed }]];
        if (/SET seen_video_ids = \?/.test(sql)) feed.seen_video_ids = p[0];
        return [/^\s*SELECT/.test(sql) ? [] : { affectedRows: 1, insertId: 1 }];
    };
    pool.query = pool.execute;
    axios.get = async () => ({ status: 200, data: { items: channel.slice(0, 10) } });
    let sent = [];
    const target = { id: C, guildId: G, type: 0, isTextBased: () => true, isThread: () => false, permissionsFor: () => null, send: async (m) => { sent.push(m.embeds[0].data.url.split('=')[1]); return { id: '1' }; } };
    const guild = { id: G, members: { me: null }, roles: { cache: new Map() }, channels: { cache: new Map([[C, target]]) } };
    const client = { isDefaultBot: true, guilds: { cache: new Map([[G, guild]]) }, channels: { cache: new Map([[C, target]]), fetch: async () => target } };
    global.botManager = { clients: new Map([['default', client]]), allClientValues: () => [client], getClientForGuild: () => client };
    const check = async () => { sent = []; await checkYouTubeFeedsForChannel(CHANNEL); return sent; };

    assert.deepEqual(await check(), []);
    channel = channel.filter((_, i) => ![1, 4, 5].includes(i));   // three are deleted, three older ones move up
    assert.deepEqual(await check(), []);
    channel.unshift(video(31, 0.01));
    assert.deepEqual(await check(), [id(31)]);
    assert.deepEqual(await check(), []);
    channel.unshift(video(32, 1.5));   // seen a day and a half late, after an outage
    assert.deepEqual(await check(), [id(32)]);
});
