/*
 * Twitch clip feeds in busy channels (LIVE-44, 29 December 2026). The bot read at most 500 clips since the day the feed was switched
 * on, the most viewed first, so once a channel had more than that a new clip, which has no views yet, was never seen.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
process.env.TWITCH_CLIENT_ID ||= 'test'; process.env.TWITCH_CLIENT_SECRET ||= 'test';
const { default: pool } = await import('../utils/db.js');
const { default: axios } = await import('axios');
const { default: logger } = await import('../utils/logger.js');
const { checkClips } = await import('../jobs/twitch-clip-checker.js');
logger.warn = () => {};

const G = '100000000000000001', C = '100000000000000011', DAY = 86_400_000;
const ago = (days) => new Date(Date.now() - days * DAY);
const clip = (id, days, views) => ({ id, title: id, url: `https://clips.twitch.tv/${id}`, created_at: ago(days).toISOString(), view_count: views, thumbnail_url: 'https://clips.invalid/x.jpg', creator_id: '1', creator_name: 'x', broadcaster_name: 'y' });

/** A feed switched on 100 days ago, in a channel with these clips; check() is one run and returns what was posted. */
function feed(clips, row = {}) {
    const f = { id: 1, guild_id: G, channel_id: C, broadcaster_id: '9', username: 'alice', enabled: 1, posted_from: ago(100), creators_filter: 'anyone', min_views: 0, last_checked: ago(0.01), ping_role_id: null, ...row };
    const seen = new Set();
    let canPost = true, sent = [];
    pool.execute = async (sql, p) => {
        if (/^SELECT \* FROM twitch_clip_feeds/.test(sql)) return [[{ ...f }]];
        if (/^SELECT clip_id/.test(sql)) return [[...seen].map((clip_id) => ({ clip_id }))];
        if (/^INSERT IGNORE INTO twitch_clip_seen/.test(sql)) seen.add(p[1]);
        if (/SET last_checked = NOW\(\)/.test(sql)) f.last_checked = new Date();
        return [{ affectedRows: 1 }];
    };
    axios.post = async () => ({ data: { access_token: 'test', expires_in: 3600 } });
    axios.get = async (url, { params } = {}) => {   // as Twitch does it: inside the window, the most viewed first, 100 a page
        if (!url.endsWith('/clips')) return { data: { data: [] } };
        const all = clips.filter((c) => c.created_at >= params.started_at && c.created_at <= params.ended_at).sort((a, b) => b.view_count - a.view_count);
        const from = Number(params.after || 0);
        return { data: { data: all.slice(from, from + 100), pagination: from + 100 < all.length ? { cursor: String(from + 100) } : {} } };
    };
    const channel = { id: C, guildId: G, type: 0, isTextBased: () => true, isThread: () => false, send: async (m) => { sent.push(m.embeds[0].data.title); } };
    const client = { user: { id: '1' }, guilds: { cache: new Map([[G, { id: G }]]) }, channels: { cache: new Map(), fetch: async () => { if (!canPost) throw new Error('Missing Access'); return channel; } } };
    global.botManager = null;
    return { f, seen, block: (b) => { canPost = !b; }, async check() { sent = []; await checkClips(client); return sent; } };
}

test('a new clip in a channel with 900 older ones is posted, once', async () => {
    const old = Array.from({ length: 900 }, (_, i) => clip(`old${i}`, 3 + i / 10, 1000 - i));
    const clips = [...old];
    const x = feed(clips);
    for (const c of old) x.seen.add(c.id);
    assert.deepEqual(await x.check(), []);
    clips.push(clip('fresh', 0.001, 0));
    assert.deepEqual(await x.check(), ['fresh']);
    assert.deepEqual(await x.check(), []);
});

test('clips that wait their turn, or that could not be posted for days, are not lost', async () => {
    const x = feed(Array.from({ length: 12 }, (_, i) => clip(`c${i}`, 0.5 - i / 100, 0)));
    assert.deepEqual([await x.check(), await x.check(), await x.check(), await x.check()].map((l) => l.length), [5, 5, 2, 0]);

    const y = feed([clip('during', 4, 0)], { last_checked: ago(5) });   // the bot has had no access for five days
    y.block(true);
    assert.deepEqual(await y.check(), []);
    y.block(false);
    assert.deepEqual(await y.check(), ['during']);
});

test('with a view minimum a clip is posted when it gets there, days later; nothing from before the feed was switched on', async () => {
    const slow = clip('slow', 10, 3);
    const x = feed([slow, clip('before', 101, 5000)], { min_views: 50 });
    assert.deepEqual(await x.check(), []);
    slow.view_count = 60;
    assert.deepEqual(await x.check(), ['slow']);
    const y = feed([clip('before', 1, 10)], { posted_from: ago(0.5), last_checked: null });
    assert.deepEqual(await y.check(), []);
});
