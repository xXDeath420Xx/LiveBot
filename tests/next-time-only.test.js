/*
 * What is switched on after its time is over waits for its next time; catching up is only for what was missed because the bot was away.
 * Holidays (their post on the day) and Discord server events (their post at the start). Question of the Day: tests/qotd-schedule.test.js.
 * Tables in memory, the dashboard's real routes, no Discord.
 */
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { miniSql } from './fixtures/mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: holidays } = await import('../dashboard/routes/api/features/holidays.js');
const { default: featureConfig } = await import('../dashboard/routes/api/features/feature-config.js');
const { runHolidayDayAnnouncements } = await import('../jobs/holiday-day-announcer.js');
const { announceStart } = await import('../core/event-reminder-manager.js');
const { _setDb: forgetSettings } = await import('../core/feature-config.js');
const { default: schedule } = await import('../commands/community/schedule.js');

const G = '100000000000000001', CH = '100000000000000010', BOT = '100000000000000003', ADMIN = '100000000000000004';
const real = { execute: pool.execute, query: pool.query, bm: global.botManager };
let server;
after(async () => { server?.close(); global.botManager = real.bm; Object.assign(pool, { execute: real.execute, query: real.query }); await pool.end().catch(() => {}); });

async function world({ timezone = 'Europe/Berlin', tables = {} } = {}) {
    const db = miniSql({ guild_settings: { rows: [{ guild_id: G, timezone }] }, holiday_countdown_pins: {}, guild_feature_config: { unique: [['guild_id', 'feature_key']] }, ...tables });
    Object.assign(pool, { execute: db.execute, query: db.execute });
    forgetSettings();
    const posts = [], may = new PermissionsBitField([P.ViewChannel, P.SendMessages, P.EmbedLinks]);
    const channel = { id: CH, name: 'news', type: 0, isTextBased: () => true, permissionsFor: () => may, send: async (m) => { posts.push(m); return { id: '1' }; } };
    const guild = { id: G, ownerId: ADMIN, channels: { cache: new Map([[CH, channel]]), fetch: async () => channel }, roles: { cache: new Map() }, members: { me: { id: BOT, permissions: may }, cache: new Map(), fetch: async () => null } };
    const client = { user: { id: BOT }, isReady: () => true, guilds: { cache: new Map([[G, guild]]) } };
    guild.client = client;
    global.botManager = { getClientForGuild: () => client, getLocalClientForGuild: () => client, guildBotMapping: new Map(), clients: new Map([['default', client]]) };
    const app = express().use(express.json());
    app.use((req, res, next) => { req.user = { id: ADMIN, username: 'ada' }; next(); });
    app.use('/api/guilds/:guildId/holidays', holidays);
    app.use('/api/guilds/:guildId/feature-config', featureConfig);
    server?.close();
    server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((ok) => server.once('listening', ok));
    const put = async (path, body) => {
        const r = await fetch(`http://127.0.0.1:${server.address().port}/api/guilds/${G}${path}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        return r.json();
    };
    return { db, posts, client, guild, put };
}

const HOLIDAYS = { holiday_countdowns: { auto: 'id', unique: [['guild_id', 'slug']], defaults: { enabled: 1, announce_channel_id: null, announce_on_day: 1, mention_role_id: null, emoji_override: null, label_override: null, last_announced_year: null } } };
const ON = { enabled: true, announceOnDay: true, announceChannelId: CH };

test('a holiday set up on its own day after 09:00 posts next year, and the page says so', async (t) => {
    const w = await world({ tables: HOLIDAYS });
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T11:00:00Z') });   // 12:00 in Berlin
    const saved = await w.put('/holidays/christmas', ON);
    assert.equal(saved.success, true);
    assert.match(saved.warnings.join(), /goes out at 09:00, and that is over for today\. The first one comes next year\./);
    assert.equal((await runHolidayDayAnnouncements(w.client, new Date())).posted, 0);
    assert.deepEqual([(await runHolidayDayAnnouncements(w.client, new Date('2027-12-25T07:59:00Z'))).posted, (await runHolidayDayAnnouncements(w.client, new Date('2027-12-25T08:05:00Z'))).posted], [0, 1], 'at 09:00 in Berlin');
});

test('set up in the morning, or long before with the bot away at 09:00: it posts today', async (t) => {
    const w = await world({ tables: HOLIDAYS });
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-25T07:00:00Z') });   // 08:00 in Berlin
    assert.deepEqual((await w.put('/holidays/christmas', ON)).warnings, []);
    assert.equal((await runHolidayDayAnnouncements(w.client, new Date('2026-12-25T08:10:00Z'))).posted, 1);

    const away = await world({ tables: HOLIDAYS });
    t.mock.timers.setTime(Date.parse('2026-11-02T12:00:00Z'));
    assert.deepEqual((await away.put('/holidays/christmas', ON)).warnings, []);
    t.mock.timers.setTime(Date.parse('2026-12-25T12:30:00Z'));
    assert.deepEqual((await away.put('/holidays/christmas', { label: 'Yule' })).warnings, [], 'another name on the day changes nothing about that');
    assert.equal((await runHolidayDayAnnouncements(away.client, new Date())).posted, 1);
    assert.match(away.posts[0].content, /Today is Yule/);
});

const EVENTS = { scheduled_events_config: { auto: 'id', defaults: { description: null, channel_id: null, location: null, start_announced_at: null } } };
const event = (event_id, status, minutes) => ({ guild_id: G, event_id, event_name: `Event ${event_id}`, status, scheduled_start: new Date(Date.now() + minutes * 60_000) });

test('announcements switched on while an event runs: that one is not "starting now", the next ones are', async () => {
    const w = await world({ tables: EVENTS });
    for (const e of [event('1', 'active', -10), event('2', 'scheduled', 30)]) w.db.insert('scheduled_events_config', e);
    const marked = () => w.db.rows('scheduled_events_config').map((e) => !!e.start_announced_at);
    assert.equal((await w.put('/feature-config/event-reminders', { dm_reminders_enabled: true })).success, true);
    assert.deepEqual(marked(), [false, false], 'announcements are still off');
    assert.equal((await w.put('/feature-config/event-reminders', { announce_enabled: true, announce_channel_id: CH })).success, true);
    assert.deepEqual(marked(), [true, false]);
    assert.deepEqual([await announceStart(G, '1', { client: w.client }), await announceStart(G, '2', { client: w.client })], [false, true]);
    assert.equal(w.posts.length, 1);

    w.db.insert('scheduled_events_config', event('3', 'active', -1));
    await w.put('/feature-config/event-reminders', { reminder_minutes: 45 });
    assert.equal(marked().at(-1), false, 'they were on already: an event that began a minute ago is announced');
});

test('the same with /schedule discord settings', async () => {
    const w = await world({ tables: EVENTS });
    w.db.insert('scheduled_events_config', event('1', 'active', -5));
    const get = (name) => ({ announce: true, announce_channel: { id: CH } })[name] ?? null;
    await schedule.handleDiscordSettings({ guild: w.guild, guildId: G, user: { id: ADMIN }, options: { getBoolean: get, getInteger: get, getChannel: get, getRole: get }, reply: async () => {} }, await import('../core/event-reminder-manager.js'));
    assert.ok(w.db.rows('scheduled_events_config')[0].start_announced_at);
});
