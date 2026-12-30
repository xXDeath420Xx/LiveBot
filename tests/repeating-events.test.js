/*
 * Discord server events that repeat, made on the page and with /schedule discord recurring-add by the same function
 * (core/event-reminder-manager.js addRepeating). Tables in memory, the dashboard's real routes; Discord is a stand-in that keeps the events.
 */
import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { ChannelType, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { miniSql } from './fixtures/mini-mysql.js';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: featureConfig } = await import('../dashboard/routes/api/features/feature-config.js');
const { _setDb: forgetSettings } = await import('../core/feature-config.js');
const { default: schedule } = await import('../commands/community/schedule.js');
const events = await import('../core/event-reminder-manager.js');

const G = '100000000000000001', VOICE = '100000000000000010', STAGE = '100000000000000011', BOT = '100000000000000003', ADMIN = '100000000000000004';
const DAY = 86_400_000;
const real = { execute: pool.execute, query: pool.query, bm: global.botManager };
let server;
after(async () => { server?.close(); global.botManager = real.bm; Object.assign(pool, { execute: real.execute, query: real.query }); await pool.end().catch(() => {}); });

async function world({ timezone = 'Europe/Berlin', may = [P.CreateEvents, P.ViewChannel, P.Connect], refuse = null } = {}) {
    const db = miniSql({
        guild_settings: { rows: [{ guild_id: G, timezone }] }, guild_feature_config: {}, guilds: { rows: [{ guild_id: G }] },
        recurring_events: { auto: 'id', defaults: { description: null, channel_id: null, location: null, duration_minutes: 60, last_created_event_id: null, last_created_at: null, active: 1, failure_count: 0, last_error: null } },
        scheduled_events_config: { auto: 'id', unique: [['event_id']], defaults: { start_announced_at: null, reminder_sent_at: null } }, event_subscriptions: {},
    });
    Object.assign(pool, { execute: db.execute, query: db.query });
    forgetSettings();
    const perms = new PermissionsBitField(may), made = [];
    const channel = (id, name, type) => [id, { id, name, type, permissionsFor: () => perms }];
    const guild = {
        id: G, name: 'Fixture', ownerId: ADMIN, channels: { cache: new Map([channel(VOICE, 'Campfire', ChannelType.GuildVoice), channel(STAGE, 'Stage', ChannelType.GuildStageVoice)]) },
        roles: { cache: new Map() }, members: { me: { id: BOT, permissions: perms }, cache: new Map(), fetch: async () => null },
        scheduledEvents: {
            async create(o) {
                if (refuse) throw new Error(refuse);
                const e = { ...o, id: String(900 + made.length), guildId: G, scheduledStartTimestamp: +o.scheduledStartTime, scheduledEndTimestamp: +o.scheduledEndTime, status: 1, channelId: o.channel ?? null };
                made.push(e);
                return e;
            },
        },
    };
    const client = { user: { id: BOT }, isReady: () => true, guilds: { cache: new Map([[G, guild]]) } };
    guild.client = client;
    global.botManager = { getClientForGuild: () => client, getLocalClientForGuild: () => client, getDefaultClient: () => client, guildBotMapping: new Map(), clients: new Map([['default', client]]) };
    const app = express().use(express.json()), log = [];
    app.use((req, res, next) => { req.user = { id: ADMIN, username: 'ada' }; res.on('finish', () => { if (res.locals.changeSummary) log.push(res.locals.changeSummary); }); next(); });
    app.use('/g/:guildId', featureConfig);
    server?.close();
    server = http.createServer(app).listen(0, '127.0.0.1');
    await new Promise((ok) => server.once('listening', ok));
    const call = async (method, path, body) => (await fetch(`http://127.0.0.1:${server.address().port}/g/${G}/event-reminders${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body && { body: JSON.stringify(body) }) })).json();
    return { db, made, guild, log, call, rows: () => db.rows('recurring_events') };
}
/** Friday in one to two weeks at 20:00 in Berlin. */
function friday() {
    const d = new Date(Date.now() + 7 * DAY);
    d.setUTCDate(d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7));
    const at = (h) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h);
    const berlin = (ms) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', hourCycle: 'h23' }).format(ms));
    return berlin(at(19)) === 20 ? at(19) : at(18);
}

test('made on the page: the first event stands in Discord, and the list says when, where and how often', async () => {
    const w = await world();
    const page = await w.call('GET', '');
    assert.deepEqual([page.start, page.rows], [{ timezone: 'Europe/Berlin' }, []]);
    const at = friday(), body = { name: 'Game night', start_at: new Date(at).toISOString(), repeat: 'weekly:2', timezone: 'Europe/Berlin', duration_minutes: 90, place: 'channel', channel_id: VOICE };
    const r = await w.call('POST', '/rows', body);
    assert.equal(r.success, true, r.error);
    assert.match(r.message, /^Every 2 weeks on Friday at 20:00 \(Europe\/Berlin\)\. The first event is in the server's events now\.$/);
    assert.deepEqual([w.made.length, w.made[0].name, w.made[0].scheduledStartTimestamp, w.made[0].scheduledEndTimestamp - at, w.made[0].channelId], [1, 'Game night', at, 90 * 60_000, VOICE]);
    const [row] = r.rows;
    assert.deepEqual([row.name, row.state, row.can], ['Game night', ['Repeats', 'ok'], ['pause', 'remove']]);
    assert.deepEqual(row.facts, ['Every 2 weeks on Friday at 20:00 (Europe/Berlin)', ['In ', { channel: VOICE }], '90 minutes', ['Next ', { at }], null]);

    assert.match((await w.call('POST', `/rows/${row.id}/pause`)).message, /^Paused\./);
    assert.equal(w.rows()[0].active, 0);
    const on = await w.call('POST', `/rows/${row.id}/resume`);
    assert.deepEqual([on.rows[0].state, w.rows()[0].active], [['Repeats', 'ok'], 1]);
    assert.equal((await w.call('DELETE', `/rows/${row.id}`)).rows.length, 0);
    assert.deepEqual(w.log, ['Added the repeating event "Game night"', 'Stopped the repeating event "Game night"', 'Started the repeating event "Game night"', 'Removed the repeating event "Game night"']);
    assert.match((await w.call('POST', `/rows/${row.id}/pause`)).error, /not on the list any more/);
});

test('what is missing is said, and nothing stays behind when Discord refuses', async () => {
    const body = { name: 'Quiz', start_at: new Date(friday()).toISOString(), repeat: 'monthly:1', timezone: 'Europe/Berlin', duration_minutes: 60, place: 'elsewhere', location: 'https://example.com' };
    let w = await world();
    assert.equal((await w.call('POST', '/rows', { ...body, location: '' })).error, 'Fill in "Place" first.');
    assert.equal((await w.call('POST', '/rows', { ...body, name: '' })).error, 'Fill in "Name" first.');
    assert.equal((await w.call('POST', '/rows', { ...body, place: 'channel' })).error, 'Choose "Channel" first.');
    assert.equal((await w.call('POST', '/rows', body)).success, true);
    assert.equal(w.made[0].entityMetadata.location, 'https://example.com');

    w = await world({ may: [P.ViewChannel, P.Connect] });
    assert.match((await w.call('POST', '/rows', body)).error, /its role needs Create Events/);
    w = await world({ may: [P.CreateEvents] });
    assert.match((await w.call('POST', '/rows', { ...body, place: 'channel', channel_id: VOICE })).error, /cannot make an event in #Campfire: it needs View Channel and Connect there/);
    w = await world({ refuse: 'Guild has too many events' });
    assert.equal((await w.call('POST', '/rows', body)).error, 'Could not make the event: Guild has too many events');
    assert.equal(w.rows().length, 0);
});

test('the command makes the same, on the server\'s own clock when no time zone is given', async () => {
    const w = await world({ timezone: 'America/New_York' }), said = [];
    const options = { name: 'Movie night', start: '2031-01-10 20:00', repeat: 'weekly:1', channel: w.guild.channels.cache.get(STAGE) };
    const get = (name) => options[name] ?? null;
    const run = () => schedule.handleRecurringAdd({ guild: w.guild, guildId: G, client: w.guild.client, user: { id: ADMIN }, options: { getString: get, getChannel: get, getInteger: get }, deferReply: async () => {}, reply: async (m) => said.push(m.content), editReply: async (m) => said.push(m.content) }, events);
    await run();
    assert.match(said[0], /bot cannot make an event in #Stage: it needs/, 'a stage needs more');
    options.channel = w.guild.channels.cache.get(VOICE);
    await run();
    assert.match(said[1], /Movie night\*\* created \(#\d+\)\.\nEvery week on Friday at 20:00 \(America\/New_York\)/);
    assert.equal(new Date(w.made[0].scheduledStartTimestamp).toISOString(), '2031-01-11T01:00:00.000Z');
    options.start = 'tomorrow';
    await run();
    assert.match(said[2], /Start must look like/);
});
