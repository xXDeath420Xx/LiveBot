/*
 * RSS feeds and podcasts (LIVE-5, 29 December 2026). The bot remembers 150 items of a feed; a podcast lists all of its episodes, so
 * everything past 150 looked new at every check and the same three old episodes were posted every 15 minutes.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
process.env.LOG_LEVEL ||= 'error';
const { default: pool } = await import('../utils/db.js');
const { default: logger } = await import('../utils/logger.js');
const { processRssFeed, parseFeed, baselineKeys } = await import('../core/rss-feed.js');
logger.warn = () => {};

const G = '100000000000000001', C = '100000000000000011', DAY = 86_400_000;
const episode = (n, daysAgo) => `<item><guid>ep-${n}</guid><title>Episode ${n}</title><link>https://example.com/${n}</link>${daysAgo == null ? '' : `<pubDate>${new Date(Date.now() - daysAgo * DAY).toUTCString()}</pubDate>`}</item>`;
const feedOf = (...items) => parseFeed(`<rss><channel><title>A podcast</title>${items.flat().join('')}</channel></rss>`);
/** Episodes 1..n, the newest first, one a week; the newest is a day old. */
const catalogue = (n, dated = true) => Array.from({ length: n }, (_, i) => episode(n - i, dated ? 1 + i * 7 : null));

/** One saved feed; check(items) is one run of the poster and returns what it posted. */
function saved(atStart, { sendFails = () => false } = {}) {
    const row = { id: 1, guild_id: G, channel_id: C, feed_url: 'https://example.com/feed', seen_ids: atStart ? JSON.stringify(baselineKeys(atStart.items)) : null };
    pool.execute = async (sql, p) => { if (/SET seen_ids = \?/.test(sql)) row.seen_ids = p[0]; else if (/COALESCE\(\?, seen_ids\)/.test(sql)) row.seen_ids = p[0] ?? row.seen_ids; return [{ affectedRows: 1 }]; };
    let sent = [];
    const channel = { id: C, guildId: G, isTextBased: () => true, isThread: () => false, type: 0, send: async (m) => { const t = m.embeds[0].data.title; if (sendFails(t)) throw new Error('Discord is busy'); sent.push(t); } };
    const guild = { id: G, channels: { cache: new Map([[C, channel]]) } };
    const client = { guilds: { cache: new Map([[G, guild]]) }, channels: { cache: new Map([[C, channel]]), fetch: async () => channel } };
    return { row, async check(now) { sent = []; await processRssFeed(row, client, { load: async () => now }); return sent; } };
}

test('a podcast with 400 episodes: nothing old is ever posted, a new episode once', async () => {
    for (const dated of [true, false]) {
        const feed = saved(feedOf(catalogue(400, dated)));
        for (let i = 0; i < 3; i++) assert.deepEqual(await feed.check(feedOf(catalogue(400, dated))), []);
        const withNew = feedOf(episode(401, dated ? 0 : null), catalogue(400, dated));
        assert.deepEqual(await feed.check(withNew), ['Episode 401']);
        assert.deepEqual(await feed.check(withNew), []);
        assert.ok(JSON.parse(feed.row.seen_ids).length <= 150);
    }
});

test('a feed that lists the oldest first is read by its dates', async () => {
    const oldestFirst = catalogue(400).reverse();
    const feed = saved(feedOf(oldestFirst));
    assert.deepEqual(await feed.check(feedOf(oldestFirst)), []);
    assert.deepEqual(await feed.check(feedOf(oldestFirst, episode(401, 0))), ['Episode 401']);
});

test('something old that turns up is remembered, not posted; a day late is fine', async () => {
    const feed = saved(feedOf(catalogue(5)));
    assert.deepEqual(await feed.check(feedOf(episode(900, 30), episode(901, 2), catalogue(5))), ['Episode 901']);
    assert.deepEqual(await feed.check(feedOf(episode(900, 30), episode(901, 2), catalogue(5))), []);
});

test('when one of several new items fails, the ones already posted do not come twice', async () => {
    let busy = true;
    const feed = saved(feedOf(catalogue(5)), { sendFails: (t) => busy && t === 'Episode 7' });
    const now = feedOf(episode(8, 0), episode(7, 0.1), episode(6, 0.2), catalogue(5));
    assert.deepEqual(await feed.check(now), ['Episode 6']);
    busy = false;
    assert.deepEqual(await feed.check(now), ['Episode 7', 'Episode 8']);
});
