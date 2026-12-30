import './fixtures/test-log-dir.js';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import pool from '../utils/db.js';
import { Collection } from 'discord.js';
import { fakePost } from './fixtures/fake-post.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/*
 * "Open a thread under each post" (Channel post rules): through the message handler itself, with the database stubbed and a made-up
 * server. A post gets its thread a few seconds later; one that a rule removed gets none; Discord's refusals end up on the page.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the message handler's modules read it while loading
const G = '100000000000000001', CH = '300000000000000009', ADMIN = 8n;
const rule = { on: true, row: {} };
const extra = { features: false, personas: [] };   // generated feature pages switched on, and a member's proxy members
const writes = [];
const answer = async (sql, p = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^UPDATE channel_post_rules/.test(s)) {
        writes.push([s, p]);
        if (rule.old) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' });
        if (/SET thread_problem = \?/.test(s)) rule.row.thread_problem = p[0];
        else [rule.row.thread_enabled, rule.row.thread_name] = p, rule.row.thread_problem = null;
        return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO channel_post_rules/.test(s)) { writes.push([s, p]); return [{ affectedRows: 1 }]; }
    if (/FROM channel_post_rules/.test(s)) return [rule.on ? [{ guild_id: p[0], channel_id: p[1] ?? CH, enabled: 1, require_image: 0, delete_violations: 1, notify_user: 0, min_level: 0, min_messages: 0, min_member_days: 0, cooldown_hours: 0, thread_enabled: 1, thread_name: null, thread_problem: null, ...rule.row }] : []];
    if (extra.features && /FROM guild_feature_config/.test(s)) return [[{ config: '{"enabled":true}', settings: '{"enabled":true}', value: '{"enabled":true}' }]];
    if (/FROM proxy_members/.test(s)) return [extra.personas];
    return /^SELECT/i.test(s) ? [[]] : [{ affectedRows: 1, insertId: 1 }];
};
const real = { execute: pool.execute, query: pool.query };
Object.assign(pool, { execute: answer, query: answer });
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { default: configCache } = await import('../utils/configCache.js');
const { default: messageCreate } = await import('../events/messageCreate.js');
const { default: journals } = await import('../events/autoThreadJournals.js');
const { threadName, postLine, threadUnderPost, postsGone, NO_PERMISSION, THREAD_CHANNELS, WAIT_MS } = await import('../core/post-threads.js');
const { default: routes } = await import('../dashboard/routes/api/features/channel-post-rules.js');
const { up } = await import('../migrations/661_post_threads.js');

let seq = 0;
/** A post, with the threads opened for it. Every test gets a server of its own, so nothing is remembered from the one before. */
function post(options = {}, { refuse, guildId = `10000000000000${String(1000 + ++seq)}` } = {}) {
    const m = fakePost(guildId, { content: 'A picture of my garden', ...options });
    m.opened = []; m.asked = 0;
    m.channel.threads = { cache: new Collection() };
    m.channel.client = m.client;
    m.startThread = async ({ name }) => {
        m.asked++;
        if (m.deleted) throw Object.assign(new Error('Unknown Message'), { code: 10008 });
        const code = typeof refuse === 'function' ? refuse(name) : refuse;
        if (code) throw Object.assign(new Error('refused'), { code });
        const thread = { id: m.id, name, ownerId: m.client.user.id, totalMessageSent: 0, delete: async () => { m.channel.threads.cache.delete(m.id); } };
        m.channel.threads.cache.set(m.id, thread);
        m.opened.push(name);
        return thread;
    };
    return m;
}
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
/** The message arrives, everything has its turn, and the wait is over. */
async function arrive(m, handler = (x) => messageCreate.execute(x)) {
    mock.timers.enable({ apis: ['setTimeout'] });
    try { await handler(m); await settle(); m.early = m.opened.length; mock.timers.tick(WAIT_MS + 1); await settle(); } finally { mock.timers.reset(); }
    return m;
}
const setRule = (row = {}, on = true) => { Object.assign(rule, { on, row, old: false }); writes.length = 0; configCache.invalidateTypeInProcess('channel_post_rules'); };

test('a post gets its thread after a moment, named after its first line; staff posts too', async () => {
    setRule();
    const m = await arrive(post());
    assert.equal(m.early, 0, 'the other rules come first');
    assert.deepEqual(m.opened, ['A picture of my garden']);
    assert.deepEqual((await arrive(post({ permissions: [ADMIN, 1n << 13n] }))).opened, ['A picture of my garden']);
    assert.deepEqual(writes, [], 'nothing to note');
});

test('no thread: switched off, no rule, a reply, a post without rules through a thread or a voice chat', async () => {
    setRule({ thread_enabled: 0 });
    assert.deepEqual((await arrive(post())).opened, []);
    setRule({}, false);
    assert.deepEqual((await arrive(post())).opened, []);
    setRule();
    const reply = post(); reply.type = 19;
    assert.deepEqual((await arrive(reply)).opened, []);
    for (const type of [11, 2]) {
        const m = post(); m.channel.type = type;
        assert.deepEqual((await arrive(m)).opened, []);
    }
});

test('a post another rule removes is left alone', async () => {
    setRule({ require_image: 1 });
    const own = await arrive(post());   // the channel's own rule
    assert.deepEqual([own.deleted, own.asked], [true, 0]);
    setRule();
    const other = await arrive(post({ content: 'going live at 8pm est, come watch' }));   // a filter further down
    assert.equal(other.deleted, true);
    assert.deepEqual(other.opened, []);
    const known = post();
    await arrive(known, async (m) => { await threadUnderPost(m); await postsGone(m.channel, [m.id]); });
    assert.equal(known.asked, 0, 'Discord is not even asked about a post that is known to be gone');
});

test('a post deleted later takes its empty thread along, but not one with answers or somebody else\'s', async () => {
    setRule();
    for (const [change, left] of [[{}, 0], [{ totalMessageSent: 1 }, 1], [{ ownerId: '200000000000000009' }, 1]]) {
        const m = await arrive(post());
        Object.assign(m.channel.threads.cache.get(m.id), change);
        await postsGone(m.channel, [m.id]);
        assert.equal(m.channel.threads.cache.size, left);
    }
});

test('names: the server\'s pattern, plain text, and never more than Discord takes', () => {
    const user = 'Ann';
    const line = (content, extra = {}) => postLine({ content, ...extra });
    assert.equal(line('**Look** at `this` _now_ <:wow:123456789012345678>\nmore'), 'Look at this now');
    assert.equal(line('\n# My garden, year 2\ntext'), 'My garden, year 2');
    assert.equal(line('the end: ||everybody lives||'), 'the end: (spoiler)');
    assert.equal(line('see [my site](https://example.com/a) https://example.org/b'), 'see my site');
    assert.equal(line('https://www.example.com/watch?v=1'), 'example.com');
    assert.equal(line('hello <@200000000000000001>', { cleanContent: 'hello @Ben' }), 'hello @Ben');
    assert.equal(line('', { poll: { question: { text: 'Tea or coffee' } } }), 'Tea or coffee');
    assert.equal(line('snake_case_name stays'), 'snake_case_name stays');
    assert.equal(threadName(null, { user, text: 'My garden' }), 'My garden');
    assert.equal(threadName(null, { user }), 'Post by Ann');
    assert.equal(threadName('{user}: {text}', { user }), 'Ann');
    assert.equal(threadName('{date} | {text} | {user}', { user, date: 'Dec 29, 2026', text: 'x'.repeat(300) }), `Dec 29, 2026 | ${'x'.repeat(78)}… | Ann`);
    for (const pattern of ['{text}', '{user} {text} {date}', '{text}'.repeat(5), 'a'.repeat(100)]) {
        const name = threadName(pattern, { user: 'u'.repeat(32), text: '\u{1F331}'.repeat(200), date: 'Dec 29, 2026' });
        assert.ok(name.length >= 1 && name.length <= 100, `${pattern}: ${name.length}`);
        assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(name), 'no half emoji');
    }
});

test('Discord has no room for more threads: the page says so, the server is left alone for a while, and a thread later clears it', async () => {
    setRule();
    const first = await arrive(post({}, { refuse: 160006 }));
    assert.match(rule.row.thread_problem, /as many open threads as Discord allows/);
    const again = await arrive(post({}, { guildId: first.guild.id }));
    assert.equal(again.asked, 0);
    const later = await arrive(post());
    assert.equal(later.opened.length, 1);
    assert.equal(rule.row.thread_problem, null);
});

test('without the permission nothing is asked of Discord, and it is noted once', async () => {
    setRule();
    for (let i = 0; i < 2; i++) {
        const m = post();
        m.channel.permissionsFor = () => ({ has: () => false });
        await arrive(m);
        assert.equal(m.asked, 0);
    }
    assert.deepEqual(writes.map((w) => w[1][0]), [NO_PERMISSION]);
});

test('a name Discord\'s AutoMod blocks: the thread opens under a neutral one; other refusals change nothing', async () => {
    setRule();
    assert.deepEqual((await arrive(post({}, { refuse: (name) => (/garden/.test(name) ? 200001 : 0) }))).opened, ['Post by grower']);
    await arrive(post({}, { refuse: 160004 }));
    assert.deepEqual(writes, []);
});

test('a grow journal channel with this switched on gets one thread, by the server\'s own rule', async () => {
    extra.features = true;
    const journal = async () => { const m = post({ channelName: 'grow-journal' }); await journals.execute(m); return m.asked; };
    setRule({}, false);
    assert.equal(await journal(), 1, 'without the rule: the journal\'s own thread, as always');
    setRule();
    assert.equal(await journal(), 0);
    extra.features = false;
});

test('a proxy member\'s post: the thread belongs to the post that stays, not to the deleted original', async () => {
    Object.assign(extra, { features: true, personas: [{ id: 3, user_id: '1', name: 'Alex', display_name: 'Alex', prefix: 'A:', suffix: null, avatar_file: null }] });
    setRule();
    const m = post({ content: 'A: my new painting', userId: '200000000000000777', channelId: '300000000000000603' });
    const repost = Object.assign(post({ content: 'my new painting', name: 'Alex' }, { guildId: m.guild.id }), { member: null, webhookId: '700000000000000001', channel: m.channel });
    const create = m.channel.createWebhook;
    m.channel.createWebhook = async (options) => ({ ...(await create(options)), send: async () => repost });
    await arrive(m);
    assert.equal(m.deleted, true);
    assert.deepEqual([m.opened, repost.opened], [[], ['my new painting']]);
    Object.assign(extra, { features: false, personas: [] });
});

test('the page\'s API: saved, kept by a page from before the update, refused where Discord has no such threads, and before the migration', async () => {
    setRule({ thread_enabled: 0 });
    const channel = { id: CH, type: 0, permissionsFor: () => ({ has: () => false }) };
    const guild = { id: G, channels: { cache: new Map([[CH, channel]]) }, roles: { cache: new Map() }, members: { me: {} } };
    globalThis.botManager = { getClientForGuild: () => ({ guilds: { cache: new Map([[G, guild]]) } }) };
    const app = express();
    app.use(express.json());
    app.use('/r/:guildId', routes);
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const put = async (body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/r/${G}/${CH}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
    try {
        const saved = await put({ thread_enabled: true, thread_name: '  {user}:\n{text} ' });
        assert.deepEqual([saved.rule.thread_enabled, saved.rule.thread_name, saved.warning], [true, '{user}: {text}', NO_PERMISSION]);
        const kept = await put({ enabled: true });
        assert.deepEqual([kept.rule.thread_enabled, kept.rule.thread_name, kept.warning], [true, '{user}: {text}', undefined]);
        writes.length = 0; channel.type = 15;   // a forum: every post is a thread already
        const refused = await put({ thread_enabled: true });
        assert.equal(refused.status, 400);
        assert.match(refused.error, /text and announcement channels/);
        assert.deepEqual(writes, [], 'nothing was saved');
        assert.equal((await put({ thread_enabled: false })).status, 200);
        channel.type = 0; rule.old = true;
        assert.equal((await put({ thread_enabled: true })).status, 200, 'the other rules are saved');
    } finally { delete globalThis.botManager; server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
});

test('the page sends the thread settings, and offers them only where Discord has such threads', async () => {
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/channel-post-rules.ejs'), { guild: { id: G }, channels: [{ id: CH, name: 'art', type: 0 }], roles: [] });
    assert.doesNotMatch(html.replace(/<script[\s\S]*?<\/script>/g, ''), /undefined|\[object/);
    assert.match(html, /const CHANNELS = \[\{"id":"300000000000000009","name":"art","type":0\}\]/);
    assert.match(html, /thread_enabled: threadSwitch\.checked, thread_name: threadName\.value\.trim\(\)/);
    assert.match(html, /\[0, 5\]\.includes\(channel\.type\)/);
    assert.deepEqual([...THREAD_CHANNELS], [0, 5]);
});

test('migration 661 adds its columns once', async () => {
    const have = ['guild_id', 'channel_id'];
    const db = { query: async (sql) => {
        if (/^SHOW COLUMNS/.test(sql)) return [have.map((Field) => ({ Field }))];
        for (const m of sql.matchAll(/ADD COLUMN (\w+)/g)) { assert.ok(!have.includes(m[1])); have.push(m[1]); }
        return [{}];
    } };
    await up(db); await up(db);
    assert.deepEqual(have.slice(2), ['thread_enabled', 'thread_name', 'thread_problem']);
});
