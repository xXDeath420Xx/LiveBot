import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { Collection, PermissionFlagsBits as P } from 'discord.js';

/*
 * What only worked by command and has a place on the dashboard now (the channel for highlighted messages, the rules of each forum), holidays
 * nobody has set up, and new TikTok videos while the bot restarts. The real API and managers with a small database in memory. No Discord.
 */
const { default: pool } = await import('../utils/db.js');
const { default: router } = await import('../dashboard/routes/api/features/feature-config.js');
const { default: holidayApi } = await import('../dashboard/routes/api/features/holidays.js');
const { invalidateGuild } = await import('../core/feature-config.js');
const { handleForum } = await import('../commands/admin/admin-forum-handler.js');
const { runHolidayDayAnnouncements } = await import('../jobs/holiday-day-announcer.js');
const { isHolidaySetUp } = await import('../core/holiday-manager.js');
const { checkStreamerVideos, startTikTokVideoChecker, stopTikTokVideoChecker } = await import('../jobs/tiktok-video-checker.js');
const { createAdaptivePoller } = await import('../core/feeds/adaptive-scheduler.js');
const { claimPost } = await import('../core/feeds/latency-ledger.js');
const { openPage } = await import('./fixtures/page-script.js');

const G = '200000000000000001', ADMIN = '100000000000000001', HELPER = '100000000000000002';
const OPEN = '400000000000000001', STAFF = '400000000000000002', IDEAS = '400000000000000003', BARE = '400000000000000004';
const real = { execute: pool.execute, query: pool.query };
let db;

/** The few statements these parts use, on plain arrays. */
async function run(sql, p = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT `highlight_channel_id` FROM `guild_settings`/.test(s)) return [db.settings ? [{ highlight_channel_id: db.settings.highlight_channel_id }] : []];
    if (/FROM `?guild_settings/.test(s) && /\*/.test(s)) throw new Error('the whole settings row is nobody\'s business here');
    if (/^INSERT INTO `guild_settings`/.test(s)) { db.settings = { highlight_channel_id: p[1] }; return [{ affectedRows: 1 }]; }
    if (/^SELECT \* FROM forum_config WHERE guild_id/.test(s)) return [db.forums.map((r) => ({ ...r }))];
    if (/^SELECT \* FROM forum_config WHERE forum_channel_id/.test(s)) return [db.forums.filter((r) => r.forum_channel_id === p[0]).map((r) => ({ ...r }))];
    if (/^INSERT INTO forum_config/.test(s)) {
        const keys = /\(([^)]*)\) VALUES/.exec(s)[1].split(', ').filter((k) => k !== 'auto_create_enabled');
        db.forums.push({ id: db.forums.length + 1, ...Object.fromEntries(keys.map((k, i) => [k, p[i]])) });
        return [{ affectedRows: 1, insertId: db.forums.length }];
    }
    if (/^UPDATE forum_config SET/.test(s)) {
        const keys = [...s.matchAll(/(\w+) = \?/g)].map((m) => m[1]).slice(0, -1);
        Object.assign(db.forums.find((r) => r.id === p.at(-1)), Object.fromEntries(keys.map((k, i) => [k, p[i]])));
        return [{ affectedRows: 1 }];
    }
    if (/^DELETE FROM forum_config/.test(s)) { const n = db.forums.length; db.forums = db.forums.filter((r) => r.forum_channel_id !== p[0]); return [{ affectedRows: n - db.forums.length }]; }
    if (/FROM holiday_countdowns/.test(s)) return [db.holidays.map((r) => ({ ...r }))];
    if (/SELECT id FROM tiktok_video_posts/.test(s)) return [db.videos.has(p[0]) ? [{ id: 1 }] : []];
    if (/^INSERT INTO tiktok_video_posts/.test(s)) { db.videos.add(p[1]); return [{ affectedRows: 1 }]; }
    if (/^INSERT IGNORE INTO feed_latency_ledger/.test(s)) { const k = `${p[2]}:${p[3]}`; if (db.ledger.has(k)) return [{ affectedRows: 0 }]; db.ledger.set(k, 'claimed'); return [{ affectedRows: 1 }]; }
    if (/^UPDATE feed_latency_ledger SET status = 'sent'/.test(s)) { db.ledger.set(`${p.at(-2)}:${p.at(-1)}`, 'sent'); return [{ affectedRows: 1 }]; }
    if (/^DELETE FROM feed_latency_ledger/.test(s)) { db.ledger.delete(`${p[1]}:${p[2]}`); return [{ affectedRows: 1 }]; }
    if (/^SELECT status FROM feed_latency_ledger/.test(s)) return [[{ status: db.ledger.get(`${p[1]}:${p[2]}`) }]];
    return /^SELECT/.test(s) ? [[]] : [{ affectedRows: 0 }];
}

const perms = (...flags) => ({ has: (f) => [].concat(f).every((x) => flags.includes(typeof x === 'string' ? P[x] : x)) });
const WRITE = [P.ViewChannel, P.SendMessages, P.EmbedLinks];
const posts = [];
const guild = { id: G, name: 'Test server', ownerId: '1', emojis: { cache: new Collection() }, roles: { cache: new Collection() } };
const me = { id: '9', user: { id: '9' }, permissions: perms(...Object.values(P)) };
const channel = (id, type, name, more = {}) => [id, {
    id, type, name, guild, guildId: G, isTextBased: () => type === 0, isThread: () => false, toString: () => `<#${id}>`,
    permissionsFor: (who) => (who === me || who?.id === ADMIN || id !== STAFF ? perms(...WRITE) : perms(P.ViewChannel)),
    send: async (m) => { posts.push([id, m]); return { id: '1' }; }, ...more,
}];
guild.channels = {
    cache: new Collection([channel(OPEN, 0, 'general'), channel(STAFF, 0, 'staff'), channel(IDEAS, 15, 'ideas', { availableTags: [{ name: 'Game' }] }), channel(BARE, 15, 'talk', { availableTags: [] })]),
    fetch: async (id) => guild.channels.cache.get(id) ?? null,
};
const member = (id, ...flags) => ({ id, permissions: perms(...flags), roles: { highest: { position: 5 }, cache: new Collection() } });
guild.members = { me, cache: new Collection(), fetch: async (id) => ({ [ADMIN]: member(ADMIN, P.Administrator), [HELPER]: member(HELPER, P.ManageGuild) })[id?.user ?? id] ?? null };
const client = { user: { id: '9' }, guilds: { cache: new Collection([[G, guild]]) } };
guild.client = client;

let server, base;
test.before(async () => {
    globalThis.botManager = { getClientForGuild: (id) => (id === G ? client : null), getDefaultClient: () => client, getAllClients: () => [client], allClientEntries: () => [['9', client]], clients: new Map([['9', client]]) };
    const app = express();
    app.use(express.json());
    app.use('/g/:guildId', (req, res, next) => { req.user = { id: req.get('x-user') || ADMIN, username: 'someone' }; next(); });
    app.use('/g/:guildId/feature-config', router);
    app.use('/g/:guildId/holidays', holidayApi);
    server = await new Promise((done) => { const s = app.listen(0, '127.0.0.1', () => done(s)); });
    base = `http://127.0.0.1:${server.address().port}/g/${G}`;
});
test.beforeEach(() => {
    db = { settings: null, forums: [], holidays: [], videos: new Set(), ledger: new Map() };
    posts.length = 0;
    pool.execute = pool.query = run;
    invalidateGuild(G);
});
test.after(async () => { stopTikTokVideoChecker(); server.close(); delete globalThis.botManager; Object.assign(pool, real); await pool.end().catch(() => {}); });
const call = async (method, path, body, as = ADMIN) => {
    const r = await fetch(`${base}/${path}`, { method, headers: { 'Content-Type': 'application/json', 'x-user': as }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, ...(await r.json()) };
};

// ── the channel for highlighted messages ──

test('the highlights channel is chosen on the dashboard, by somebody who can write there', async () => {
    assert.equal((await call('GET', 'feature-config/highlights')).config.highlight_channel_id ?? null, null);
    const refused = await call('PUT', 'feature-config/highlights', { highlight_channel_id: STAFF }, HELPER);
    assert.equal(refused.status, 400);
    assert.match(refused.error, /You cannot write in #staff yourself/);
    assert.equal(db.settings, null);
    assert.equal((await call('PUT', 'feature-config/highlights', { highlight_channel_id: IDEAS })).status, 400, 'a forum is no text channel');
    assert.equal((await call('PUT', 'feature-config/highlights', { highlight_channel_id: STAFF })).config.highlight_channel_id, STAFF);
    assert.equal((await call('PUT', 'feature-config/highlights', { highlight_channel_id: STAFF }, HELPER)).status, 200, 'what is saved may stay');
    assert.equal((await call('PUT', 'feature-config/highlights', { highlight_channel_id: '' })).status, 200);
    assert.equal(db.settings.highlight_channel_id, null);
});

test('the section on the page shows the saved channel, saves another one, and says why not', async () => {
    let answer = { success: true, config: { highlight_channel_id: STAFF } };
    const page = await openPage({
        view: 'partials/manage/_highlights', locals: { guild: { id: G }, channels: [{ id: OPEN, name: 'general', type: 0 }, { id: STAFF, name: 'staff', type: 0 }] }, inline: true,
        routes: { 'GET /api/': () => ({ success: true, config: { highlight_channel_id: STAFF } }), 'PUT /api/': () => answer },
    });
    await page.settle();
    const box = page.$('#cfk-hl-channel');
    assert.equal(box.value, STAFF);
    answer = { success: true, config: { highlight_channel_id: OPEN } };
    box.value = OPEN;
    page.click(page.$('#cfk-hl-save'));
    await page.settle();
    const put = page.fetched.find((f) => f.method === 'PUT');
    assert.match(put.url, /feature-config\/highlights$/);
    assert.deepEqual(typeof put.body === 'string' ? JSON.parse(put.body) : put.body, { highlight_channel_id: OPEN });
    assert.equal(page.text('#cfk-hl-status'), 'Saved');
    answer = { status: 400, error: 'You cannot write there.' };
    page.click(page.$('#cfk-hl-save'));
    await page.settle();
    assert.equal(page.text('#cfk-hl-status'), 'You cannot write there.');
});

// ── the rules of a forum ──

const RULES = { require_tag: true, default_slowmode: '30', default_auto_archive: '1440', auto_lock_on_archive: false, default_reaction_emoji: '👍' };

test('a forum gets its rules on the page, they are changed and taken away there', async () => {
    const start = await call('GET', 'feature-config/forums');
    assert.deepEqual([start.rows, start.addOff], [[], null]);
    assert.deepEqual(start.spec.listEdit.find((f) => f.key === 'forum_channel_id').options.map((o) => o.label), ['#ideas', '#talk']);

    const added = await call('POST', 'feature-config/forums/rows', { forum_channel_id: IDEAS, ...RULES });
    assert.equal(added.success, true, added.error);
    const [row] = added.rows;
    assert.deepEqual([row.name, row.facts.filter(Boolean)], ['#ideas', ['Needs a tag', 'Slowmode 30 seconds', 'Archived after 1 day', 'Reacts with 👍']]);
    const { id, ...saved } = db.forums[0];
    assert.deepEqual(saved, { guild_id: G, forum_channel_id: IDEAS, require_tag: 1, default_slowmode: 30, default_auto_archive: 1440, auto_lock_on_archive: 0, default_reaction_emoji: '👍' });
    assert.equal((await call('POST', 'feature-config/forums/rows', { forum_channel_id: IDEAS, ...RULES })).status, 400, 'a forum is on the list once');

    const changed = await call('PUT', `feature-config/forums/rows/${id}`, { ...RULES, require_tag: false, default_reaction_emoji: '' });
    assert.equal(changed.success, true, changed.error);
    assert.deepEqual([db.forums[0].require_tag, db.forums[0].default_reaction_emoji, db.forums[0].default_slowmode], [0, null, 30]);
    assert.equal((await call('DELETE', `feature-config/forums/rows/${id}`)).success, true);
    assert.deepEqual(db.forums, []);
});

test('rules that would delete every post, or a reaction that is none, are refused in words, on the page and in the command', async () => {
    const add = (more) => call('POST', 'feature-config/forums/rows', { forum_channel_id: BARE, ...RULES, ...more });
    assert.match((await add({})).error, /#talk has no tags, so requiring one would delete every post/);
    assert.match((await add({ require_tag: false, default_reaction_emoji: 'thumb' })).error, /has to be one emoji/);
    assert.equal((await add({ forum_channel_id: OPEN })).status, 400, 'no forum');
    const said = [];
    const command = (sub, options) => handleForum({
        guild, deferReply: async () => {}, editReply: async (m) => { said.push(m); },
        options: { getChannel: () => guild.channels.cache.get(options.forum), getBoolean: (n) => options[n] ?? null, getInteger: (n) => options[n] ?? null, getString: (n) => options[n] ?? null, get: (n) => (n in options ? {} : null) },
    }, sub);
    await command('setup', { forum: BARE, 'require-tag': true });
    assert.match(said.pop(), /has no tags/);
    await command('setup', { forum: IDEAS, 'require-tag': true, slowmode: 10 });
    await command('setup', { forum: IDEAS, 'auto-archive': 60 });
    assert.deepEqual([db.forums[0].require_tag, db.forums[0].default_slowmode, db.forums[0].default_auto_archive], [1, 10, 60], 'what is not given stays');
    await command('disable', { forum: IDEAS });
    assert.deepEqual(db.forums, []);
});

// ── holidays nobody has set up ──

const ROW = { id: 1, guild_id: G, slug: 'fourtwenty', enabled: 1, announce_on_day: 1, announce_channel_id: null, mention_role_id: null, emoji_override: null, label_override: null, last_announced_year: null };

test('a holiday that is on without a channel is not set up yet, and nothing is posted on its day', async () => {
    db.holidays = [ROW];
    const day = new Date('2027-04-20T15:00:00Z');
    assert.deepEqual(await runHolidayDayAnnouncements(client, day), { checked: 1, posted: 0, failed: 0 });
    assert.deepEqual(posts, []);
    const seen = async () => (await call('GET', 'holidays')).holidays.find((h) => h.slug === 'fourtwenty');
    assert.deepEqual([(await seen()).enabled, (await seen()).setUp], [true, false]);
    db.holidays = [{ ...ROW, announce_channel_id: OPEN }];
    assert.equal((await seen()).setUp, true);
    assert.equal(isHolidaySetUp({ announceOnDay: true, announceChannelId: null }, { channel_id: OPEN }), true, 'a pinned countdown is one way');
    assert.equal(isHolidaySetUp({ announceOnDay: false, announceChannelId: OPEN }, null), false);
});

// ── TikTok videos while the bot restarts ──

const video = (n) => ({ video_id: `70000000000000000${n}`, url: `https://www.tiktok.com/@kestrel/video/${n}`, title: `Video ${n}`, description: '', posted_at: new Date().toISOString() });
const creator = { streamer_id: 1, username: 'kestrel', profile_image_url: null, subscriptions: [{ subscription_id: 5, guild_id: G, video_announcement_channel_id: OPEN, tiktok_embed_video: 0 }] };
const check = (videos) => checkStreamerVideos(client, creator, { latest: async () => videos });

test('a restart between two videos: the second is not begun, not marked as seen, and posted at the next start', async () => {
    stopTikTokVideoChecker();   // resets nothing by itself
    startTikTokVideoChecker(client);
    const room = guild.channels.cache.get(OPEN), send = room.send;
    room.send = async (m) => { stopTikTokVideoChecker(); return send(m); };   // the signal comes while the first is being sent
    try { await check([video(1), video(2)]); } finally { room.send = send; }
    assert.equal(posts.length, 1);
    assert.deepEqual([...db.videos], [video(1).video_id], 'the first is done and marked');
    startTikTokVideoChecker(client);
    await check([video(1), video(2)]);
    assert.equal(posts.length, 2, 'the second comes, the first does not come twice');
    assert.equal(db.videos.size, 2);
    stopTikTokVideoChecker();
});

test('a video that Discord did not take, or that another process left half done, is not marked as seen', async () => {
    startTikTokVideoChecker(client);
    const room = guild.channels.cache.get(OPEN), send = room.send;
    room.send = async () => { throw new Error('Discord is away'); };
    try { await check([video(3)]); } finally { room.send = send; }
    assert.equal(db.videos.size, 0);
    db.ledger.set(`${video(3).video_id}:${OPEN}`, 'claimed');
    assert.deepEqual(await claimPost({ platform: 'tiktok', sourceId: video(3).video_id, channelId: OPEN }), { ok: false, reason: 'already posted', unfinished: true });
    await check([video(3)]);
    assert.deepEqual([db.videos.size, posts.length], [0, 0], 'it waits until that claim is old enough to be taken over');
    db.ledger.set(`${video(3).video_id}:${OPEN}`, 'sent');
    await check([video(3)]);
    assert.deepEqual([db.videos.size, posts.length], [1, 0], 'posted already: only marked');
    stopTikTokVideoChecker();
});

test('stop() takes no further source, also in the middle of a round, and start() goes on with them', async () => {
    const ran = [];
    let clock = 1_000_000;
    const poller = createAdaptivePoller({
        name: 'test', concurrency: 1, list: async () => ['a', 'b', 'c'].map((key) => ({ key })), interval: () => 1, now: () => clock, rand: () => 0,
        run: async ({ key }) => { ran.push(key); if (ran.length === 1) poller.stop(); },
    });
    await poller.tick();
    assert.deepEqual(ran, ['a']);
    poller.start();
    clock += 60_000;
    await poller.tick();
    poller.stop();
    assert.deepEqual(ran.slice(1).sort(), ['a', 'b', 'c']);
});
