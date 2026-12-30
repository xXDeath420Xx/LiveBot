import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import pool from '../utils/db.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/*
 * Bump reminders: DISBOARD's own "Bump done" starts the wait, one reminder goes out when it is over, to the chosen role only, and not in
 * the server's quiet hours. An in-memory row and fake channels: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);   // the message handler's modules read it while loading
const real = { execute: pool.execute, query: pool.query };
let zone = 'UTC';
pool.execute = pool.query = async (sql) => (/FROM guild_settings/.test(sql) ? [[{ timezone: zone }]] : [[]]);
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const bumps = await import('../core/bump-reminder.js');
const { DISBOARD_ID, onDisboardMessage, runBumpReminders, saveBumpReminder, loadBumpReminder, isQuiet } = bumps;
const { clockInZone } = await import('../utils/guild-timezone.js');
const { default: messageCreate } = await import('../events/messageCreate.js');
const { default: route } = await import('../dashboard/routes/features/bump-reminder.js');

const G = '200000000000000001', CH = '400000000000000001', OTHER = '400000000000000002', ROLE = '500000000000000001', STAFF = '300000000000000001';
const at = Date.UTC(2026, 11, 29, 20, 0, 0), MIN = 60_000;
const DONE = { description: 'Bump done! :thumbsup:\nCheck it out [on DISBOARD](https://disboard.org/server/1)', image: { url: 'https://disboard.org/images/bot-command-image-bump-0a1b2c.png' } };

/** One server with its row, and what was sent in it. */
function world(row = {}) {
    const w = { row: row && { guild_id: G, enabled: 1, channel_id: CH, role_id: ROLE, message: null, wait_minutes: 120, quiet_from: null, quiet_to: null, last_bump_at: null, last_bump_channel_id: null, remind_at: null, reminded_at: null, problem: null, ...row }, sent: [], queries: 0 };
    const same = (a, b) => new Date(a).getTime() === new Date(b).getTime();
    w.db = { execute: async (sql, p = []) => {
        const s = sql.replace(/\s+/g, ' ').trim();
        w.queries++;
        if (w.old) throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' });
        if (/^SELECT .* WHERE guild_id = \?/.test(s)) return [w.row ? [{ ...w.row }] : []];
        if (/WHERE enabled = 1 AND remind_at <= \?/.test(s)) return [w.row?.enabled && w.row.remind_at && w.row.remind_at <= p[0] ? [{ ...w.row }] : []];
        if (/SET last_bump_at = \?/.test(s)) {
            if (w.row.last_bump_at && !(w.row.last_bump_at < p[4])) return [{ affectedRows: 0 }];
            Object.assign(w.row, { last_bump_at: p[0], last_bump_channel_id: p[1], remind_at: p[2], problem: null });
            return [{ affectedRows: 1 }];
        }
        if (/SET remind_at = NULL/.test(s)) {
            if (!w.row.remind_at || !same(w.row.remind_at, p[2])) return [{ affectedRows: 0 }];
            Object.assign(w.row, { remind_at: null, reminded_at: p[0] });
            return [{ affectedRows: 1 }];
        }
        if (/SET problem = \?/.test(s)) { w.row.problem = p[0]; return [{ affectedRows: 1 }]; }
        if (/^INSERT INTO bump_reminders/.test(s)) {
            const [guild_id, enabled, channel_id, role_id, message, wait_minutes, quiet_from, quiet_to, remind_at] = p;
            w.row = { ...w.row, guild_id, enabled, channel_id, role_id, message, wait_minutes, quiet_from, quiet_to, remind_at, problem: null };
            return [{ affectedRows: 1 }];
        }
        throw new Error('unexpected SQL: ' + s);
    } };
    const channel = (id, name) => ({ id, name, isTextBased: () => true, permissionsFor: () => ({ has: () => !w.readOnly?.includes(id) }), send: async (m) => { if (w.refuse) throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); w.sent.push({ in: id, ...m }); } });
    const member = { id: STAFF, permissions: { has: (p) => p !== 8n && p !== 1n << 17n }, roles: { highest: { position: 5 } } };   // Manage Server, but may not mention every role
    w.guild = {
        id: G, name: 'Test server', ownerId: '300000000000000009', channels: { cache: new Map([[CH, channel(CH, 'bumps')], [OTHER, channel(OTHER, 'general')]]), fetch: async () => { throw new Error('Unknown Channel'); } },
        roles: { cache: new Map([[ROLE, { id: ROLE, name: 'Bumpers', mentionable: true }], [G, { id: G, name: '@everyone' }]]) },
        members: { me: { permissions: { has: () => true } }, fetch: async () => member },
    };
    w.client = { isDefaultBot: false };
    w.bump = (over = {}, now = at) => onDisboardMessage({ guild: w.guild, client: w.client, channelId: OTHER, createdTimestamp: at + 123, author: { id: DISBOARD_ID }, embeds: [DONE], ...over }, { db: w.db, now });
    w.tick = (now) => runBumpReminders({ db: w.db, now, botManager: { getClientForGuild: () => (w.offline ? undefined : { guilds: { cache: new Map([[G, w.guild]]) } }) } });
    w.save = (body) => saveBumpReminder({ guild: w.guild, userId: STAFF, body, db: w.db });
    return w;
}

test('a bump, and two hours later one reminder that pings the chosen role only', async () => {
    const w = world();
    await w.bump();
    await w.tick(at + 119 * MIN);
    assert.equal(w.sent.length, 0);
    await w.tick(at + 120 * MIN);
    await w.tick(at + 121 * MIN);
    assert.deepEqual(w.sent, [{ in: CH, content: `<@&${ROLE}> ${bumps.DEFAULT_MESSAGE}`, allowedMentions: { parse: [], roles: [ROLE] } }]);
    assert.equal(w.row.remind_at, null);
});

test('only DISBOARD\'s own success message counts, in any of its languages', async () => {
    const w = world();
    await w.bump({ embeds: [{ description: 'Please wait another 59 minutes until the server can be bumped' }] });
    await w.bump({ embeds: [] });
    await w.bump({ author: { id: STAFF } });
    await w.bump({ embeds: [{ description: 'nice', image: { url: 'https://example.com/https://disboard.org/images/bot-command-image-bump.png' } }] });
    assert.equal(w.row.remind_at, null);
    await w.bump({ embeds: [{ description: '\u8868\u793a\u9806\u3092\u30a2\u30c3\u30d7\u3057\u305f\u3088', image: { url: 'https://disboard.org/images/bot-command-image-bump.png?v=1' } }] });
    assert.equal(w.row.remind_at.getTime(), at + 120 * MIN);
});

test('the next bump moves the reminder; the same answer again, or an old one, does not', async () => {
    const w = world();
    await w.bump();
    await w.bump({}, at + 5000);   // the same message once more, as an edit
    await w.bump({ createdTimestamp: at + 60 * MIN }, at + 60 * MIN);
    await w.tick(at + 121 * MIN);
    assert.equal(w.sent.length, 0);
    await w.tick(at + 180 * MIN);
    assert.equal(w.sent.length, 1);
    await w.bump({ createdTimestamp: at + 60 * MIN }, at + 200 * MIN);
    assert.equal(w.row.remind_at, null, 'Discord sent an old message again');
});

test('the message handler hands DISBOARD\'s messages over, before it stops at bots', async () => {
    const w = world();
    const stub = pool.execute;
    pool.execute = pool.query = async (sql, p) => (/bump_reminders/.test(sql) ? w.db.execute(sql, p) : stub(sql, p));
    try {
        await messageCreate.execute({ id: '900000000000000001', guild: w.guild, channel: w.guild.channels.cache.get(OTHER), channelId: OTHER, client: w.client, author: { id: DISBOARD_ID, bot: true }, embeds: [DONE], content: '', createdTimestamp: Date.now(), attachments: new Map(), mentions: {}, system: false });
        for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    } finally { pool.execute = pool.query = stub; }
    assert.ok(w.row.remind_at > new Date());
    assert.equal(w.row.last_bump_channel_id, OTHER);
});

test('quiet hours in the server\'s time zone: it waits, and goes out when they are over', async () => {
    zone = 'America/New_York';   // five hours behind in December: 20:00 UTC is 15:00 there
    const w = world({ quiet_from: '17:00', quiet_to: '08:30' });
    await w.bump();
    for (const minutes of [120, 600, 17.5 * 60 - 1]) await w.tick(at + minutes * MIN);
    assert.equal(w.sent.length, 0);
    await w.tick(at + 17.5 * 60 * MIN);   // 08:30 the next morning
    assert.equal(w.sent.length, 1);
    zone = 'UTC';
    assert.deepEqual([[22 * 60 + 59, false], [23 * 60, true], [0, true], [7 * 60 + 59, true], [8 * 60, false]].map(([m]) => isQuiet('23:00', '08:00', m)), [false, true, true, true, false]);
    assert.deepEqual([isQuiet('09:00', '17:00', 600), isQuiet('09:00', '17:00', 1020), isQuiet(null, '08:00', 60)], [true, false, false]);
    assert.deepEqual(clockInZone(Date.UTC(2026, 11, 29, 0, 5), 'UTC'), { weekday: 2, minutes: 5 });
    assert.deepEqual(clockInZone(Date.UTC(2026, 11, 29, 0, 5), 'UTC-7'), { weekday: 1, minutes: 17 * 60 + 5 });
});

test('off, not connected, two processes at once, and days late', async () => {
    const off = world({ enabled: 0 });
    await off.bump();
    assert.equal(off.row.remind_at, null);
    const w = world();
    await w.bump();
    w.offline = true;
    await w.tick(at + 121 * MIN);
    assert.ok(w.row.remind_at, 'still owed');
    w.offline = false;
    await Promise.all([w.tick(at + 122 * MIN), w.tick(at + 122 * MIN)]);
    assert.equal(w.sent.length, 1);
    const late = world();
    await late.bump();
    await late.tick(at + 60 * 60 * MIN);
    assert.deepEqual([late.sent.length, late.row.remind_at], [0, null]);
    const old = world(); old.old = true;
    await old.bump();
    await old.tick(at);
    assert.equal((await loadBumpReminder(G, old.guild, { db: old.db })).enabled, 0, 'before the migration');
});

test('what went wrong is kept for the page, and cleared by the next one that works', async () => {
    const w = world({ role_id: null, channel_id: null });
    w.refuse = true;
    await w.bump();
    await w.tick(at + 120 * MIN);
    assert.match(w.row.problem, /may not write in #general/);
    w.refuse = false;
    await w.bump({ createdTimestamp: at + 130 * MIN }, at + 130 * MIN);
    await w.tick(at + 250 * MIN);
    assert.equal(w.row.problem, null);
    assert.deepEqual([w.sent[0].in, w.sent[0].allowedMentions.roles], [OTHER, []], 'where it was bumped, without a ping');
    w.guild.channels.cache.clear();
    await w.bump({ createdTimestamp: at + 260 * MIN }, at + 260 * MIN);
    await w.tick(at + 380 * MIN);
    assert.match(w.row.problem, /channel no longer exists/);
});

test('saving: a role they could ping themselves, both quiet hours or none, and a pending reminder follows', async () => {
    const w = world(null);
    const form = { bump_enabled: 'on', bump_channel_id: CH, bump_role_id: ROLE, bump_wait: '120', bump_message: ' Time to bump \r\n', bump_quiet_from: '23:00', bump_quiet_to: '08:00' };
    assert.equal(await w.save(form), null);
    assert.deepEqual([w.row.enabled, w.row.message, w.row.quiet_from, w.row.remind_at], [1, 'Time to bump', '23:00', null]);
    w.guild.roles.cache.get(ROLE).mentionable = false;
    w.row.role_id = null;
    assert.match(await w.save(form), /cannot ping "Bumpers" yourself/);
    assert.match(await w.save({ ...form, bump_role_id: G }), /other than @everyone/);
    assert.match(await w.save({ ...form, bump_role_id: '', bump_quiet_to: '' }), /need a start and an end/);
    assert.match(await w.save({ ...form, bump_role_id: '', bump_quiet_to: '23:00' }), /same time/);
    assert.match(await w.save({ ...form, bump_role_id: '', bump_wait: '3' }), /between 10 and 1440/);
    assert.match(await w.save({ ...form, bump_role_id: '', bump_channel_id: '400000000000000099' }), /text channel of this server/);
    assert.equal(w.row.role_id, null, 'nothing of a refused form is saved');
    await w.bump();
    await w.save({ ...form, bump_role_id: '', bump_wait: '60' });
    assert.equal(w.row.remind_at.getTime(), at + 60 * MIN);
    await w.save({ bump_wait: '60' });
    assert.deepEqual([w.row.enabled, w.row.remind_at], [0, null], 'switched off: nothing is sent later');
});

test('a saved role is not pinged with the words of somebody who may not ping it', async () => {
    const saved = { message: 'Time to bump', quiet_from: null };
    const form = { bump_enabled: 'on', bump_channel_id: CH, bump_role_id: ROLE, bump_wait: '120', bump_message: 'Time to bump' };
    const as = async (row, body) => { const w = world({ ...saved, ...row }); w.guild.roles.cache.get(ROLE).mentionable = false; return [await w.save({ ...form, ...body }), w.row]; };
    const NO = /cannot ping "Bumpers" yourself/;
    assert.match((await as({}, { bump_message: 'Look at my own server' }))[0], NO, 'other words');
    assert.match((await as({}, { bump_channel_id: OTHER }))[0], NO, 'another channel');
    assert.match((await as({}, { bump_wait: '10' }))[0], NO, 'another wait');
    assert.match((await as({ enabled: 0 }, {}))[0], NO, 'switched on again');
    assert.match((await as({ enabled: 0 }, { bump_enabled: undefined, bump_message: 'Look at my own server' }))[0], NO, 'words for whoever switches it on next');
    assert.equal((await as({}, {}))[0], null, 'nothing changed');
    assert.equal((await as({}, { bump_quiet_from: '23:00', bump_quiet_to: '08:00' }))[0], null, 'only quieter');
    const [off, row] = await as({}, { bump_enabled: undefined });
    assert.deepEqual([off, row.enabled, row.role_id], [null, 0, ROLE], 'anybody may switch it off');
    const [out, without] = await as({}, { bump_role_id: '', bump_message: 'My words' });
    assert.deepEqual([out, without.role_id, without.message], [null, null, 'My words'], 'or take the role out');
});

test('a new channel has to be one they can read and write in themselves', async () => {
    const form = { bump_enabled: 'on', bump_channel_id: OTHER, bump_wait: '120' };
    const w = world({ role_id: null });
    w.readOnly = [OTHER, CH];
    assert.match(await w.save(form), /cannot write in #general yourself/);
    assert.equal(w.row.channel_id, CH, 'nothing was saved');
    assert.equal(await w.save({ ...form, bump_channel_id: CH }), null, 'the saved one stays');
    w.guild.ownerId = STAFF;
    assert.equal(await w.save(form), null, 'the owner can write everywhere');
});

test('the page: every field has a label, says where it stands, and the form comes back with the refusal', async () => {
    const views = path.join(import.meta.dirname, '../dashboard/views');
    const w = world({ last_bump_at: new Date(at), remind_at: new Date(at + 120 * MIN), problem: 'The last reminder was not posted: its channel no longer exists.', quiet_from: '23:00', quiet_to: '08:00' });
    const roles = [{ id: ROLE, name: 'Bumpers', position: 2 }], channels = [{ id: CH, name: 'bumps', type: 0 }];
    const render = (bumpReminder) => createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/reminders.ejs'), { guild: { id: G }, roles, channels, reminders: [], bumpReminder })
        .replace(/<script[\s\S]*?<\/script>/g, '').match(/<form class="cf-section"[\s\S]*?<\/form>/)[0];
    const html = render(await loadBumpReminder(G, w.guild, { db: w.db }));
    for (const [tag] of html.matchAll(/<(?:input|select|textarea)\b[^>]*>/g)) {
        const id = / id="([^"]+)"/.exec(tag)?.[1];
        assert.ok(id ? html.includes(`for="${id}"`) : /aria-label="/.test(tag), tag);
    }
    assert.match(html, /Next reminder <time [^>]*data-cf-time[^>]*>29 Dec( 2026)?, 22:00 UTC</);
    assert.match(html, /its channel no longer exists/);
    for (const text of [html, render(undefined)]) assert.doesNotMatch(text, /undefined|null|NaN|Invalid/);

    const app = express();
    app.use(express.urlencoded({ extended: false }), (req, res, next) => { req.guildObject = w.guild; req.user = { id: STAFF }; next(); });
    app.use('/manage/:guildId', route);
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    try {
        const post = async (body) => decodeURIComponent((await fetch(`http://127.0.0.1:${server.address().port}/manage/${G}/bump-reminder`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(body) })).headers.get('location'));
        assert.match(await post({ bump_quiet_from: '23:00' }), /page=reminders&error=Quiet hours need a start and an end/);
        assert.match(await post({ bump_wait: '120' }), /page=reminders&success=saved$/);
    } finally { server.closeAllConnections(); await new Promise((ok) => server.close(ok)); }
});
