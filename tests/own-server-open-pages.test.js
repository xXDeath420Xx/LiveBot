import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { twoServers, HERE, STAFF, MEMBER } from './fixtures/two-servers.js';

/*
 * Pages that stand outside the server pages, so that neither the sign-in for a server nor dashboard/middleware/same-server.js looks at
 * them: each has to know by itself who may see what. No database, Discord or network.
 */
const { default: pool } = await import('../utils/db.js');
const { default: analytics } = await import('../dashboard/routes/twitch-analytics-page.js');
const { default: bots } = await import('../dashboard/routes/bots.js');
const { default: publicSchedule } = await import('../dashboard/routes/public-schedule.js');
const real = { execute: pool.execute, query: pool.query };

/** What a SELECT answers with, by the table's name; every statement is kept. */
let rows = {}, asked = [];
pool.execute = pool.query = async (sql, p = []) => {
    asked.push(String(sql).replace(/\s+/g, ' ').trim());
    const table = String(sql).match(/FROM (\w+)/)?.[1], r = rows[table];
    return [/^\s*SELECT/.test(sql) ? (typeof r === 'function' ? r(sql, p) : r) ?? [] : { affectedRows: 1 }];
};
const wrote = () => asked.filter((q) => !q.startsWith('SELECT'));
let user = null;
const app = express();
app.use(express.json(), (req, _res, next) => { req.user = user; next(); });
app.use(analytics, bots, publicSchedule);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const visit = async (path, headers = {}, body = null) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${path}`, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { headers });
    return { status: r.status, text: await r.text() };
};
test.after(async () => { server.close(); Object.assign(pool, real); delete globalThis.botManager; await pool.end().catch(() => {}); });
test.beforeEach(() => { rows = {}; asked = []; user = null; });

test('the numbers of every connected Twitch channel are for the collector on this machine only', async () => {
    rows = { twitch_role_sync_config: [{ bid: '901', login: 'ada', follower_count: 120, subscriber_count: 14, bits_total_period: 3300 }] };
    const own = await visit('/metrics/twitch-analytics');
    assert.equal(own.status, 200);
    assert.match(own.text, /certifried_twitch_subscribers\{broadcaster_id="901",login="ada"\} 14/);
    // The web server in front says whom it asks for; so does Cloudflare.
    for (const header of ['x-real-ip', 'x-forwarded-for', 'cf-connecting-ip']) {
        asked = [];
        const r = await visit('/metrics/twitch-analytics', { [header]: '203.0.113.9' });
        assert.equal(r.status, 404, header);
        assert.doesNotMatch(r.text, /ada|certifried_twitch/);
        assert.deepEqual(asked, [], 'nothing is read for them either');
    }
});

test('which bot answers in a server is decided by its administrators of today, not by those of the sign-in', async () => {
    const w = twoServers().install();
    w.guild.members.fetch = async (id) => ({ id, permissions: { has: () => false }, roles: { cache: new Map(), highest: { position: 1 } } });   // STAFF owns the server
    rows = { custom_bots: [{ bot_id: '700000000000000001', owner_user_id: MEMBER, enabled: 1 }], guild_bot_mapping: [{ bot_id: '700000000000000002' }] };
    const signedIn = (id) => ({ id, username: 'kestrel', guilds: [{ id: HERE, permissions: '8' }] });
    for (const bot of ['default', '700000000000000001']) {
        user = signedIn(MEMBER);
        const r = await visit(`/api/bots/${bot}/assign`, {}, { guildId: HERE });
        assert.equal(r.status, 403, bot);
        assert.match(r.text, /You need the Administrator permission in that server/);
    }
    assert.deepEqual([wrote(), w.ours], [[], []]);
    user = signedIn(STAFF);
    assert.equal((await visit('/api/bots/default/assign', {}, { guildId: HERE })).status, 200);
    assert.equal(wrote().length, 1);
});

test('a server no bot of ours can ask in: wait for it, or no; only its very first bot goes by the sign-in', async () => {
    const NEW = '200000000000000009', BOT_ID = '700000000000000001';
    twoServers().install();
    const manager = globalThis.botManager;
    user = { id: MEMBER, username: 'kestrel', guilds: [{ id: NEW, permissions: '8' }] };
    const bot = { custom_bots: [{ bot_id: BOT_ID, owner_user_id: MEMBER, enabled: 1 }] };
    const assign = async () => { asked = []; const r = await visit(`/api/bots/${BOT_ID}/assign`, {}, { guildId: NEW }); return [r.status, JSON.parse(r.text).error, wrote().length]; };

    manager.isStarting = () => true;
    rows = bot;
    assert.deepEqual(await assign(), [503, 'The bot is still starting. Try again in a minute.', 0]);
    manager.isStarting = () => false;

    const gone = [403, 'The bot is not in this server.', 0];
    rows = { ...bot, guilds: [{ 1: 1 }] };   // the one question for both tables: the server was served, or somebody else gave it a bot
    assert.deepEqual(await assign(), gone);
    rows = { ...bot, guilds: () => { throw new Error('the database is away'); } };
    assert.deepEqual(await assign(), gone, 'nor does a question without an answer mean yes');
    rows = bot;
    assert.deepEqual(await assign(), [200, undefined, 1], 'nobody of ours has ever been there');
    const question = asked.find((q) => q.includes('FROM guilds'));
    assert.match(question, /FROM guild_bot_mapping WHERE guild_id = \? AND \(assigned_by IS NULL OR assigned_by <> \?\)/, 'one\'s own first choice can be changed again');
});

test('the public copy of an event schedule holds what the page shows, and only while the event is on', async () => {
    const event = { id: 1, slug: 'marathon', name: 'Marathon', is_active: 1, secret: 'one' };
    rows = {
        schedule_events: (sql) => (event.is_active || !/is_active = 1/.test(sql) ? [event] : []),
        schedule_schedules: [{ id: 2, name: 'Day one', slug: 'day-one', secret: 'two', hidden_secret: 'three' }],
        schedule_items: [{ id: 3, game_name: 'Tetris', runners: 'Ada', notes: 'the capture card is loose', custom_data: null }],
    };
    const r = await visit('/api/schedule/marathon/export');
    assert.deepEqual([r.status, JSON.parse(r.text).schedules], [200, [{ id: 2, name: 'Day one', slug: 'day-one', items: [{ id: 3, game_name: 'Tetris', runners: 'Ada' }] }]]);
    event.is_active = 0;
    assert.equal((await visit('/api/schedule/marathon/export')).status, 404);
});
