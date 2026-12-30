/*
 * The Fortnite news feed against the real tables: it posts what is new once, remembers it, and needs nothing of the sprite tracker, which was
 * closed on 30 December 2026 (its tables go with migrations/by-hand/781_drop_sprites.js). The site and Discord are made up.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { runFortniteFeedOnce } from '../jobs/fortnite-feed-checker.js';

const G = '100000000000000781', NEWS = '100000000000000782';
const day = (date, name) => ({ data: { date: `${date}T00:00:00Z`, entries: [{ brItems: [{ name }] }] } });

test('a new story is posted once, and stays posted after the next runs', async (t) => {
    const realFetch = globalThis.fetch;
    const [others] = await pool.query('SELECT id FROM fortnite_feeds WHERE enabled = 1');
    assert.deepEqual(others, [], 'a throwaway database without feeds of others');
    t.after(async () => {
        globalThis.fetch = realFetch;
        await pool.query('DELETE FROM fortnite_feeds WHERE guild_id = ?', [G]);
        await pool.query('DELETE FROM fortnite_feed_seen WHERE guild_id = ?', [G]);
        await pool.end();
    });
    const asked = [], sent = [];
    let shop = day('2026-12-29', 'Tea Pot');
    globalThis.fetch = async (url) => { asked.push(String(url)); return { ok: true, status: 200, json: async () => shop, text: async () => '' }; };
    const guild = { id: G };
    const channel = {
        id: NEWS, type: 0, guildId: G, guild, name: 'news', isTextBased: () => true, isThread: () => false,
        messages: { fetch: async () => new Map(sent.map((m, i) => [String(i), { createdTimestamp: Date.now(), content: m.content, embeds: m.embeds, author: { username: 'bot' } }])) },
        send: async (m) => { sent.push(m); return { id: String(sent.length) }; },
    };
    guild.channels = { cache: new Map([[NEWS, channel]]), fetch: async () => channel };
    const client = { guilds: { cache: new Map([[G, guild]]) }, channels: { cache: new Map([[NEWS, channel]]), fetch: async () => channel } };
    guild.client = client; channel.client = client;
    const seen = async () => (await pool.query('SELECT item_id FROM fortnite_feed_seen WHERE guild_id = ? ORDER BY item_id', [G]))[0].map((r) => r.item_id);

    await pool.query('INSERT INTO fortnite_feeds (guild_id, channel_id, sources, enabled) VALUES (?, ?, ?, 1)', [G, NEWS, JSON.stringify(['shop'])]);
    await runFortniteFeedOnce(client);
    assert.deepEqual([sent.length, await seen()], [0, ['shop:2026-12-29']], 'what was there before the feed is only remembered');

    shop = day('2026-12-30', 'Garden Chair');
    await runFortniteFeedOnce(client);
    assert.deepEqual(sent.map((m) => [m.embeds[0].title, m.embeds[0].description]), [['Item shop — 2026-12-30', 'Garden Chair']]);
    assert.deepEqual(await seen(), ['shop:2026-12-29', 'shop:2026-12-30']);

    sent[0].embeds = [];   // also when nobody can tell from the channel any more
    await runFortniteFeedOnce(client);
    assert.equal(sent.length, 1, 'not a second time');
    assert.equal((await seen()).length, 2);
    assert.ok(asked.every((url) => url === 'https://fortnite-api.com/v2/shop'), asked.join());
    const [[feed]] = await pool.query('SELECT enabled, last_checked FROM fortnite_feeds WHERE guild_id = ?', [G]);
    assert.ok(feed.enabled && feed.last_checked);
});
