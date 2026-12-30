import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import axios from 'axios';
import { miniDb } from './fixtures/mini-sql.js';

/*
 * Servers are told when an account they follow stops working: a Twitch account that was deleted or banned, an X or
 * Bluesky account that cannot be read, and a mistyped X name when the feed is added. Before, all of these were silent.
 * Pool, Twitch, X and Bluesky are fakes.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const G = '100000000000000001', CH = '100000000000000005', CH2 = '100000000000000006';
const POST_ID = String(BigInt(Date.UTC(2026, 10, 23, 12) - 1288834974657) << 22n);   // a made-up X post of 23 November 2026
const { default: pool } = await import('../utils/db.js');
const health = await import('../core/feeds/feed-health.js');

const tables = { streamers: [], twitter_feeds: [], bluesky_feeds: [] };
const db = miniDb(tables);
const real = { execute: pool.execute, query: pool.query, getConnection: pool.getConnection, get: axios.get };
Object.assign(pool, { execute: db.execute, query: db.query, getConnection: db.getConnection });
after(async () => { const { get, ...p } = real; axios.get = get; Object.assign(pool, p); delete global.botManager; health._reset(); await pool.end().catch(() => {}); });
beforeEach(() => { health._reset(); for (const t of Object.values(tables)) t.splice(0); });
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { response: { status } });

test('Twitch accounts that are gone are remembered, and forgotten when they are back', async () => {
    const { syncUsernames } = await import('../jobs/twitch-identity-sync.js');
    db.on(/FROM streamers WHERE platform = 'twitch' AND platform_user_id REGEXP/, () => tables.streamers);
    tables.streamers.push(
        { streamer_id: 1, username: 'still_here', platform_user_id: '11', gone_since: null },
        { streamer_id: 2, username: 'deleted_one', platform_user_id: '22', gone_since: null },
        { streamer_id: 3, username: 'back_again', platform_user_id: '33', gone_since: new Date('2026-12-01') });
    const known = { 11: 'still_here', 33: 'back_again' };
    const getUsers = async (ids) => ids.filter((i) => known[i]).map((id) => ({ id, login: known[id] }));
    const r = await syncUsernames({ getUsers });
    assert.deepEqual(r.missing, ['deleted_one (22)']);
    assert.equal(tables.streamers[0].gone_since, null);
    const since = tables.streamers[1].gone_since;
    assert.ok(since instanceof Date);
    assert.equal(tables.streamers[2].gone_since, null, 'the account came back');
    await syncUsernames({ getUsers });
    assert.equal(tables.streamers[1].gone_since, since, 'the first day it was missed is kept');

    // Twitch does not answer: nobody is called gone.
    tables.streamers[1].gone_since = null;
    assert.deepEqual((await syncUsernames({ getUsers: async () => [] })).missing, []);
    assert.deepEqual(tables.streamers.map((s) => s.gone_since), [null, null, null]);
});

test('an X account that shows nothing any more counts as failing; one that never posted does not', async () => {
    const { pollTwitterAccount } = await import('../core/twitter-feed.js');
    const poll = (feed, answer) => pollTwitterAccount('some_name', [{ id: 1, guild_id: G, channel_id: CH, ...feed }], { read: async () => answer, clientFor: () => ({ guilds: { cache: new Map() } }) });
    const state = () => health.snapshot().find((s) => s.key === 'twitter:some_name');
    await poll({ last_tweet_id: POST_ID }, { ok: true, tweets: [], source: 'fxtwitter' });
    assert.equal(state().fails, 1);
    assert.equal(state().lastError, 'no posts visible');
    await poll({ last_tweet_id: null }, { ok: true, tweets: [], source: 'fxtwitter' });
    assert.equal(state().fails, 0, 'a new feed of a quiet account is fine');
    await assert.rejects(poll({ last_tweet_id: null }, { ok: false, tweets: [], source: 'none', error: 'FxTwitter 500' }));
    assert.equal(state().fails, 1);
});

test('a Bluesky account that is gone is told apart from Bluesky being down', async () => {
    const { checkBlueskyFeeds } = await import('../core/bluesky-feed.js');
    const client = { isDefaultBot: true, guilds: { cache: new Map([[G, { id: G }]]) }, isReady: () => true };
    global.botManager = { clients: new Map([['1', client]]), getClientForGuild: () => client, allClientValues: () => [client], allClientEntries: () => [['1', client]] };
    tables.bluesky_feeds.push({ id: 1, guild_id: G, bluesky_handle: 'Gone.bsky.social', channel_id: CH, filter_replies: 1, filter_reposts: 1, last_post_uri: null });
    const keys = () => Object.fromEntries(health.snapshot().map((s) => [s.key, s.fails]));
    axios.get = async () => { throw httpError(400); };
    await checkBlueskyFeeds(client);
    assert.deepEqual(keys(), { 'bluesky:appview': 0, 'bluesky:gone.bsky.social': 1 });
    axios.get = async () => { throw httpError(502); };
    await checkBlueskyFeeds(client);
    assert.deepEqual(keys(), { 'bluesky:appview': 1, 'bluesky:gone.bsky.social': 1 });
    axios.get = async () => ({ status: 200, data: { feed: [] } });
    await checkBlueskyFeeds(client);
    assert.deepEqual(keys(), { 'bluesky:appview': 0, 'bluesky:gone.bsky.social': 0 });
});

test('an X name: links and @names are read, impossible ones refused, and a miss is asked again', async () => {
    const { xNameFrom, lookUpXAccount } = await import('../core/twitter-feed.js');
    for (const t of ['some_name', '@some_name', ' https://x.com/some_name?s=20 ', 'https://twitter.com/some_name/status/1', 'x.com/@some_name']) assert.equal(xNameFrom(t), 'some_name', t);
    for (const t of ['', null, 'some name', 'name.bsky.social', 'https://example.com/x', 'ünïcode', 'a'.repeat(21)]) assert.equal(xNameFrom(t), null, String(t));
    let n = 0;
    const flaky = async () => (++n < 3 ? { valid: false } : { valid: true, username: 'Some_Name' });
    assert.deepEqual(await lookUpXAccount('some_name', { check: flaky, pauseMs: 0 }), { name: 'Some_Name', found: true });
    assert.deepEqual(await lookUpXAccount('nobody', { check: async () => { throw new Error('down'); }, tries: 2, pauseMs: 0 }), { name: 'nobody', found: false });
});

test('adding an X feed: an impossible name is refused, one X does not confirm is saved with a warning', async () => {
    const { default: feedsRouter } = await import('../dashboard/routes/api/features/feeds.js');
    const app = express();
    app.use(express.json());
    app.use('/api/guilds/:guildId/feeds', feedsRouter);
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    db.on(/^INSERT INTO twitter_feeds/, (_, p) => { tables.twitter_feeds.push({ guild_id: p[0], twitter_username: p[1], channel_id: p[2] }); return { affectedRows: 1 }; });
    const post = async (body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${G}/feeds/twitter`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    try {
        axios.get = async () => { throw httpError(404); };
        const bad = await post({ twitter_username: 'two words', channel_id: CH });
        assert.equal(bad.status, 400);
        assert.match(bad.body.error, /not an X username/);
        const unsure = await post({ twitter_username: '@quiet_one', channel_id: CH });
        assert.equal(unsure.status, 200);
        assert.match(unsure.body.warning, /did not confirm that @quiet_one exists/);
        axios.get = async () => ({ data: { code: 200, user: { screen_name: 'Quiet_Two' } } });
        const sure = await post({ twitter_username: 'https://x.com/quiet_two', channel_id: CH2 });
        assert.equal(sure.body.warning, undefined);
        assert.deepEqual(tables.twitter_feeds.map((f) => f.twitter_username), ['quiet_one', 'Quiet_Two']);
    } finally { server.close(); }
});

test('the notice and the lists use the same words, and a missing table breaks neither', async () => {
    const { listFeedProblems, feedStates, FEED_PROBLEM_SOURCES } = await import('../core/feed-problems.js');
    assert.deepEqual(FEED_PROBLEM_SOURCES.filter((s) => ['Twitch streamer', 'X account', 'Bluesky account', 'TikTok videos'].includes(s.kind)).map((s) => [s.kind, s.page]),
        [['Twitch streamer', 'streamers'], ['X account', 'feeds'], ['Bluesky account', 'feeds'], ['TikTok videos', 'tiktok']]);
    const says = 'No posts can be read since 23 December. The account may be renamed.';
    const answer = { query: async (sql) => {
        if (/streamers s/.test(sql)) throw Object.assign(new Error('no column'), { code: 'ER_BAD_FIELD_ERROR' });
        if (/FROM twitter_feeds f JOIN/.test(sql)) return [[{ id: 4, label: '@some_name', error: says, fails: null }]];
        if (/SELECT id, last_tweet_id/.test(sql)) return [[{ id: 4, last_tweet_id: POST_ID }, { id: 5, last_tweet_id: null }]];
        if (/feed_latency_ledger/.test(sql)) return [[{ platform: 'youtube', feed_id: '9', sent_at: String(Date.UTC(2026, 11, 20)) }]];
        return [[]];
    } };
    assert.deepEqual((await listFeedProblems(G, { db: answer })).map((p) => [p.kind, p.label, p.error, p.href]), [['X account', '@some_name', says, `/manage/${G}?page=feeds`]]);
    const states = await feedStates(G, { db: answer });
    assert.equal(states['twitter:4'].problem, says);
    assert.equal(states['twitter:4'].lastPostAt.toISOString().slice(0, 10), '2026-11-23');
    assert.equal(states['twitter:5'].lastPostAt, null);
    assert.equal(states['youtube:9'].lastPostAt.toISOString().slice(0, 10), '2026-12-20');
    assert.deepEqual(await feedStates(G, { db: { query: async () => { throw new Error('no table'); } } }), {});
});

async function renderFeeds(locals) {
    const { createViewEngine } = await import('../dashboard/services/view-engine.js');
    const views = path.join(root, 'dashboard/views');
    const engine = createViewEngine({ viewsDir: views, cache: false });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feeds-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, 'partials/manage/feeds'))}) %>`);
        return await engine.renderFile(file, { guild: { id: G, members: {} }, guildId: G, channels: [{ id: CH, name: 'feeds', type: 0 }], roles: [], redditFeeds: [], youtubeFeeds: [], twitterFeeds: [], blueskyFeeds: [], rssFeeds: [], ...locals });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the page shows the last post and the trouble; Reddit only where an old feed still exists', async () => {
    const html = await renderFeeds({
        twitterFeeds: [{ id: 4, twitter_username: '@some_name', channel_id: CH }, { id: 5, twitter_username: 'new_one', channel_id: CH }],
        feedStates: { 'twitter:4': { lastPostAt: new Date('2026-11-23T03:46:00Z'), problem: 'No posts can be read since 23 <December>.' } },
    });
    assert.match(html, /data-fd-problem>No posts can be read since 23 &lt;December&gt;\./);
    assert.match(html, /Last post <time [^>]*>23 Nov 2026<\/time>/);
    assert.match(html, /Nothing posted yet/);
    assert.match(html, />@some_name</);
    assert.doesNotMatch(html, /fd-reddit|<dt>Reddit|Reddit feeds are paused/, 'nothing about Reddit without a feed for it');
    const old = await renderFeeds({ redditFeeds: [{ id: 1, subreddit: 'gaming', channel_id: CH }] });
    assert.match(old, /Reddit feeds are paused/);
    assert.ok(old.indexOf('fd-reddit-title') > old.indexOf('fd-youtube-title'), 'and below the feeds that work');
});

test('one Bluesky account may post in two channels: the key has the channel, and the migration can run twice', async () => {
    const { up } = await import('../migrations/636_bluesky_feed_channels.js');
    const sql = [];
    await up({ query: async (q) => { sql.push(q); return [[]]; } });
    assert.match(sql[0], /ADD UNIQUE KEY IF NOT EXISTS \w+ \(guild_id, bluesky_handle\(191\), channel_id\)/);
    assert.match(sql[1], /DROP INDEX IF EXISTS uniq_guild_handle$/);
    const gone = await import('../migrations/635_streamers_gone_since.js');
    await gone.up({ query: async (q) => { sql.push(q); } });
    assert.match(sql[2], /ADD COLUMN IF NOT EXISTS gone_since DATETIME NULL/);
});
