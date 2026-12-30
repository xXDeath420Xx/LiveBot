/*
 * "Also add the next streams to Discord events" (core/twitch-schedule-events.js): in step with the schedule, one event per stream, nothing
 * that staff made by hand is ever touched, and when Discord does not allow it (permission, 100 open events) the page can say so.
 */
import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionsBitField } from 'discord.js';
import pool from '../utils/db.js';
import { miniDb } from './fixtures/mini-sql.js';
import { cancelLeftovers, eventCounts, eventOf, isScheduleEvent, setDiscordEvents, settled, syncEvents } from '../core/twitch-schedule-events.js';
import TwitchScheduleManager from '../core/twitch-schedule-manager.js';

const G = '100000000000000001', BOT = '100000000000000901', STAFF = '100000000000000031';
const HOUR = 3_600_000, T0 = Math.floor(Date.now() / HOUR) * HOUR + 24 * HOUR;
const at = (hours) => new Date(T0 + hours * HOUR).toISOString();
/** A stream as Twitch lists it, `hours` after tomorrow. */
const planned = (id, hours, title = 'Cozy farming', more = {}) => ({ id, title, start_time: at(hours), end_time: at(hours + 3), category: { id: '1', name: 'Stardew Valley' }, ...more });
const refuse = (code, status = 400) => Object.assign(new Error(`Discord ${code}`), { code, status });

/** A server's events with Discord's own rules. */
function server({ permissions = ['CreateEvents'], events = [] } = {}) {
    const all = new Map(), did = [];
    let n = 0;
    const client = { user: { id: BOT }, isDefaultBot: true };
    const add = (o, creatorId) => {
        const id = `2000000000000000${String(++n).padStart(2, '0')}`;
        const e = { id, client, creatorId, name: o.name, description: o.description || null, entityMetadata: o.entityMetadata || null, recurrenceRule: o.recurrenceRule || null, status: o.status || 1,
            scheduledStartTimestamp: +new Date(o.scheduledStartTime), scheduledEndTimestamp: +new Date(o.scheduledEndTime) };
        all.set(id, e);
        return e;
    };
    const guild = {
        id: G, client, members: { me: { id: BOT, permissions: new PermissionsBitField(permissions) } },
        scheduledEvents: {
            fetch: async () => { did.push(['list']); if (guild.away) throw refuse(0, 503); return new Map([...all].filter(([, e]) => e.status < 3)); },
            create: async (o) => {
                if (!guild.members.me.permissions.has('CreateEvents')) throw refuse(50013, 403);
                if ([...all.values()].filter((e) => e.status < 3).length >= 100) throw refuse(30038);
                if (+new Date(o.scheduledStartTime) <= Date.now() || o.entityType !== 3 || !o.scheduledEndTime || !o.entityMetadata.location || o.name.length > 100) throw refuse(50035);
                did.push(['create', o.name]);
                return add(o, BOT);
            },
            edit: async (id, o) => {
                const e = all.get(id);
                if (!e) throw refuse(10070, 404);
                if (e.creatorId !== BOT) throw new Error('an event somebody made by hand was touched');
                if (e.status !== 1) throw refuse(180000);
                did.push([o.status === 4 ? 'cancel' : 'change', e.name, Object.keys(o).filter((k) => k !== 'reason').sort().join(',')]);
                if (o.status) e.status = o.status;
                if (o.name) e.name = o.name;
                if (o.scheduledStartTime) Object.assign(e, { scheduledStartTimestamp: +o.scheduledStartTime, scheduledEndTimestamp: +o.scheduledEndTime });
                return e;
            },
        },
    };
    client.guilds = { cache: new Map([[G, guild]]), fetch: async () => { throw refuse(10004, 404); } };
    for (const e of events) add(e, e.by || STAFF);
    return { guild, client, all, did, add, byHand: (o) => add(o, STAFF), open: () => [...all.values()].filter((e) => e.status === 1).sort((a, b) => a.scheduledStartTimestamp - b.scheduledStartTimestamp),
        take: () => did.splice(0).filter((d) => d[0] !== 'list') };
}
function database(...syncs) {
    const db = miniDb({
        twitch_schedule_sync_config: (syncs.length ? syncs : [{}]).map((s, i) => ({ id: i + 1, guild_id: G, streamer_id: 3, is_enabled: 1, discord_events: 1, events_problem: null, events_waiting: 0, ...s })),
        twitch_schedule_events: [], streamers: [{ streamer_id: 3, username: 'juniper_plays', platform: 'twitch' }],
    }, { keys: { twitch_schedule_events: ['guild_id', 'streamer_id', 'segment_id'] } });
    db.on(/^INSERT IGNORE INTO twitch_schedule_events/, (q, p) => {
        const t = db.tables.twitch_schedule_events;
        if (t.some((r) => r.guild_id === p[0] && r.streamer_id === p[1] && r.segment_id === p[2])) return { affectedRows: 0 };
        t.push({ guild_id: p[0], streamer_id: p[1], segment_id: p[2], sync_id: p[3], event_id: null, starts_at: p[4], shown: null, removed: 0, touched_at: new Date() });
        return { affectedRows: 1 };
    }).on(/LEFT JOIN twitch_schedule_sync_config c/, () => db.tables.twitch_schedule_events
        .filter((e) => !db.tables.twitch_schedule_sync_config.some((c) => c.id === e.sync_id && c.is_enabled && c.discord_events)).map((e) => ({ ...e, username: 'juniper_plays' })))
        .on(/^DELETE FROM twitch_schedule_events WHERE starts_at </, () => {
            const t = db.tables.twitch_schedule_events, old = t.filter((r) => +new Date(r.starts_at) < Date.now() - 24 * HOUR);
            for (const r of old) t.splice(t.indexOf(r), 1);
            return { affectedRows: old.length };
        }).on(/^SELECT sync_id, COUNT/, () => [{ sync_id: 1, n: db.tables.twitch_schedule_events.filter((r) => r.event_id && !r.removed).length }]);
    pool.execute = db.execute; pool.query = db.query;
    return { db, rows: db.tables.twitch_schedule_events, config: db.tables.twitch_schedule_sync_config };
}
const look = (s, segments, more = {}) => syncEvents({ client: s.client, sync: { id: 1, guild_id: G, streamer_id: 3, username: 'juniper_plays' }, segments, ...more });

test('every stream to come gets one event, once, with what people need to know', async () => {
    const { rows, config } = database(), s = server();
    const list = [planned('b', 24, 'Boss night'), planned('a', 0), planned('started', -25), planned('soon', -24)];
    assert.deepEqual(await look(s, list), { made: 2, changed: 0, cancelled: 0, waiting: 0, problem: null });
    const [first] = s.open();
    assert.deepEqual([first.name, first.entityMetadata.location, first.scheduledStartTimestamp, first.scheduledEndTimestamp], ['juniper_plays: Cozy farming', 'https://twitch.tv/juniper_plays', T0, T0 + 3 * HOUR]);
    assert.match(first.description, /^Stardew Valley\n\nFrom juniper_plays's stream schedule\. This event changes with it\.$/);
    assert.ok(isScheduleEvent(first));
    assert.deepEqual(s.take(), [['create', 'juniper_plays: Cozy farming'], ['create', 'juniper_plays: Boss night']], 'the next one first');
    for (let i = 0; i < 3; i++) assert.deepEqual(await look(s, list), { made: 0, changed: 0, cancelled: 0, waiting: 0, problem: null });
    assert.deepEqual([s.take(), rows.length, config[0].events_problem], [[], 2, null]);
    assert.equal((await eventCounts(G)).get(1), 2);
});

test('off, as every schedule is at first, or before the migration: Discord is not even asked', async () => {
    const { config } = database({ discord_events: 0 }), s = server();
    assert.equal(await look(s, [planned('a', 0)]), null);
    Object.assign(config[0], { discord_events: 1, is_enabled: 0 });
    assert.equal(await look(s, [planned('a', 0)]), null);
    pool.execute = async () => { throw Object.assign(new Error('no such column'), { code: 'ER_BAD_FIELD_ERROR' }); };
    assert.deepEqual([await look(s, [planned('a', 0)]), await cancelLeftovers(s.client), (await eventCounts(G)).size, await setDiscordEvents(1, G, true)], [null, 0, 0, false]);
    assert.deepEqual(s.did, []);
});

test('a new time or title changes the event, and only that; what staff changed stays', async () => {
    database();
    const s = server();
    await look(s, [planned('a', 0), planned('b', 24)]);
    const [a] = s.open();
    a.name = 'Community night with juniper';                    // staff renamed it
    s.take();
    assert.deepEqual(await look(s, [planned('a', 2), planned('b', 24, 'Boss night')]), { made: 0, changed: 2, cancelled: 0, waiting: 0, problem: null });
    assert.deepEqual(s.take(), [['change', 'Community night with juniper', 'scheduledEndTime,scheduledStartTime'], ['change', 'juniper_plays: Cozy farming', 'name']]);
    assert.deepEqual([a.name, a.scheduledStartTimestamp], ['Community night with juniper', T0 + 2 * HOUR]);
    await look(s, [planned('a', 2), planned('b', 24, 'Boss night')]);
    assert.deepEqual(s.take(), []);
});

test('taken out of the schedule: cancelled. Further ahead than Twitch lists: left as it is', async () => {
    const { rows } = database(), s = server();
    const list = [planned('a', 0), planned('b', 24), planned('c', 48), planned('d', 72)];
    await look(s, list);
    s.take();
    // b was taken out; a is one date of a weekly stream that is called off; d is beyond the 20 streams Twitch lists now
    assert.equal((await look(s, [planned('c', 48)], { calledOff: [planned('a', 0)], listedUntil: T0 + 48 * HOUR })).cancelled, 2);
    assert.deepEqual([s.open().map((e) => e.scheduledStartTimestamp), rows.map((r) => r.segment_id)], [[T0 + 48 * HOUR, T0 + 72 * HOUR], ['c', 'd']]);
    await look(s, []);
    assert.deepEqual([s.open(), rows], [[], []], 'nothing planned any more');
});

test('no answer from Twitch changes nothing; nothing planned cancels', async () => {
    database();
    const s = server(), m = new TwitchScheduleManager(s.client), sync = { id: 1, guild_id: G, streamer_id: 3, username: 'juniper_plays', platform_user_id: '42', schedule_source: 'twitch' };
    const answers = (answered, segments) => { m.getPlannedStreams = async () => ({ answered, segments, more: false }); };
    answers(true, [planned('a', 0), planned('b', 24)]);
    assert.equal((await m.syncDiscordEvents(sync)).made, 2);
    answers(false, []);
    assert.equal(await m.syncDiscordEvents(sync), null);
    assert.equal(s.open().length, 2);
    answers(true, [planned('a', 0, 'Cozy farming', { canceled_until: at(3) }), planned('b', 24)]);
    assert.equal((await m.syncDiscordEvents(sync)).cancelled, 1);
    answers(true, []);
    await m.syncDiscordEvents(sync);
    assert.equal(s.open().length, 0);
});

test('events made by hand are left alone, and their streams get no second event', async () => {
    database();
    const s = server();
    const hand = (hours, o) => s.byHand({ name: 'Game night', scheduledStartTime: at(hours), scheduledEndTime: at(hours + 1), ...o });
    hand(0, { entityMetadata: { location: 'twitch.tv/Juniper_Plays' } });              // this very stream
    hand(24, { name: 'Movie night' });                                                  // same time, something else
    hand(48, { name: 'juniper_plays2 is live' });                                       // another streamer
    hand(-168, { name: 'juniper_plays every week', recurrenceRule: { frequency: 2 }, status: 1 });  // repeats: covers the stream a week later at hour 0 and 168
    const before = JSON.stringify([...s.all.values()].map((e) => [e.id, e.name, e.status]));
    const out = await look(s, [planned('a', 0), planned('b', 24), planned('c', 48), planned('w', 168), planned('x', 170)]);
    assert.equal(out.made, 3, 'b, c and x');
    await look(s, []);
    assert.equal(JSON.stringify([...s.all.values()].slice(0, 4).map((e) => [e.id, e.name, e.status])), before);
});

test('one that staff deleted is not made again; one that has begun is not touched', async () => {
    const { rows } = database(), s = server();
    await look(s, [planned('a', 0), planned('b', 24)]);
    const [a, b] = s.open();
    s.all.delete(a.id);
    b.status = 2;                                              // Discord started it
    s.take();
    for (let i = 0; i < 2; i++) await look(s, [planned('a', 1), planned('b', 26, 'Later')]);
    assert.deepEqual(s.take(), []);
    await look(s, []);
    assert.deepEqual([s.take(), b.status, rows.map((r) => r.segment_id)], [[], 2, ['b']], 'the row of a running one stays, so it gets no second event');
});

test('a stream about to begin keeps its event; one moved to a time that is over loses it', async () => {
    const { rows } = database(), s = server();
    await look(s, [planned('a', 0), planned('b', 24)]);
    s.take();
    const soon = Date.now() + 30_000, iso = new Date(soon).toISOString();
    const row = rows.find((r) => r.segment_id === 'a');
    Object.assign(row, { starts_at: new Date(soon), shown: JSON.stringify(eventOf({ ...planned('a', 0), start_time: iso, end_time: new Date(soon + HOUR).toISOString() }, 'juniper_plays')) });
    await look(s, [{ ...planned('a', 0), start_time: iso, end_time: new Date(soon + HOUR).toISOString() }, planned('b', 24)]);
    assert.deepEqual(s.take(), []);
    await look(s, [planned('b', -30)]);
    assert.deepEqual(s.take().map((d) => d[0]), ['cancel', 'cancel']);
});

test('100 open events: the next streams come first, the page knows how many wait, and they come when there is room', async () => {
    const { config } = database(), s = server();
    for (let i = 0; i < 98; i++) s.byHand({ name: `Event ${i}`, scheduledStartTime: at(500 + i), scheduledEndTime: at(501 + i) });
    const list = [planned('d', 72), planned('a', 0), planned('c', 48), planned('b', 24)];
    assert.deepEqual(await look(s, list), { made: 2, changed: 0, cancelled: 0, waiting: 2, problem: 'full' });
    assert.deepEqual(s.open().slice(0, 2).map((e) => e.scheduledStartTimestamp), [T0, T0 + 24 * HOUR]);
    assert.deepEqual([config[0].events_problem, config[0].events_waiting], ['full', 2]);
    for (const e of [...s.all.values()].slice(0, 5)) e.status = 3;
    assert.deepEqual(await look(s, list), { made: 2, changed: 0, cancelled: 0, waiting: 0, problem: null });
    assert.deepEqual([config[0].events_problem, config[0].events_waiting], [null, 0]);
});

test('without Create Events: nothing is made, and it is said', async () => {
    const { config, rows } = database(), s = server({ permissions: ['ManageEvents'] });
    assert.equal((await look(s, [planned('a', 0)])).problem, 'permission');
    assert.deepEqual([s.take(), rows, config[0].events_problem], [[], [], 'permission']);
    s.guild.members.me.permissions = new PermissionsBitField(['CreateEvents']);
    assert.deepEqual([(await look(s, [planned('a', 0)])).made, config[0].events_problem], [1, null]);
    // Discord says no although it looks allowed
    s.guild.scheduledEvents.create = async () => { throw refuse(50013, 403); };
    assert.equal((await look(s, [planned('a', 0), planned('b', 24)])).problem, 'permission');
    assert.equal(rows.length, 1);
});

test('two processes at once, and one that stopped in the middle, make one event', async () => {
    const { db, rows } = database(), s = server();
    const { create } = s.guild.scheduledEvents;
    // the website is making it: its row is there, the event not yet
    rows.push({ guild_id: G, streamer_id: 3, segment_id: 'a', sync_id: 1, event_id: null, starts_at: new Date(T0), shown: null, removed: 0, touched_at: new Date() });
    assert.equal((await look(s, [planned('a', 0)])).made, 0);
    // it stopped after Discord had made the event
    await create({ ...eventOf(planned('a', 0), 'juniper_plays'), scheduledStartTime: at(0), scheduledEndTime: at(3), entityType: 3, entityMetadata: { location: 'https://twitch.tv/juniper_plays' } });
    rows[0].touched_at = new Date(Date.now() - HOUR);
    assert.equal((await look(s, [planned('a', 0)])).made, 0);
    assert.deepEqual([s.open().length, rows[0].event_id], [1, s.open()[0].id]);
    // it stopped before
    rows.push({ guild_id: G, streamer_id: 3, segment_id: 'b', sync_id: 1, event_id: null, starts_at: new Date(T0 + 24 * HOUR), shown: null, removed: 0, touched_at: new Date(Date.now() - HOUR) });
    assert.equal((await look(s, [planned('a', 0), planned('b', 24)])).made, 1);
    await Promise.all([look(s, [planned('c', 48)]), look(s, [planned('c', 48)])]);
    assert.equal(s.open().filter((e) => e.scheduledStartTimestamp === T0 + 48 * HOUR).length, 1);
    // both looked before either had written its row
    rows.push({ guild_id: G, streamer_id: 3, segment_id: 'd', sync_id: 1, event_id: null, starts_at: new Date(T0 + 72 * HOUR), shown: null, removed: 0, touched_at: new Date() });
    db.on(/^SELECT \* FROM twitch_schedule_events/, () => rows.filter((r) => r.segment_id !== 'd'));
    assert.equal((await look(s, [planned('c', 48), planned('d', 72)])).made, 0);
});

test('two schedules of one streamer share the events and do not undo each other', async () => {
    const { config } = database({ id: 1 }, { id: 2 }), s = server();
    const second = (segments) => syncEvents({ client: s.client, sync: { id: 2, guild_id: G, streamer_id: 3, username: 'juniper_plays' }, segments });
    await look(s, [planned('a', 0)]);
    assert.deepEqual(await second([planned('a', 0), planned('custom:2026-12-31', 0, 'Own calendar'), planned('b', 24)]), { made: 1, changed: 0, cancelled: 0, waiting: 0, problem: null });
    await second([]);
    assert.deepEqual(s.open().map((e) => e.scheduledStartTimestamp), [T0], 'only its own is cancelled');
    config[0].discord_events = 0;
    assert.equal(await cancelLeftovers(s.client), 1);
    assert.equal((await second([planned('a', 0)])).made, 1, 'the other one takes over');
});

test('switched off, paused or removed: the coming events are cancelled, those by hand and the running one stay', async () => {
    const { config, rows } = database(), s = server();
    s.byHand({ name: 'juniper_plays charity', scheduledStartTime: at(100), scheduledEndTime: at(101) });
    await look(s, [planned('a', 0), planned('b', 24), planned('c', 48)]);
    s.open()[0].status = 2;
    assert.equal(await cancelLeftovers(s.client), 0, 'all in use');
    config.length = 0;
    s.guild.members.me.permissions = new PermissionsBitField([]);
    assert.equal(await cancelLeftovers(s.client), 0);
    assert.equal(rows.length, 3, 'without the permission it waits');
    s.guild.members.me.permissions = new PermissionsBitField(['ManageEvents']);
    assert.equal(await cancelLeftovers(s.client), 2);
    assert.deepEqual([[...s.all.values()].map((e) => e.status), rows], [[1, 2, 4, 4], []]);
});

test('another bot of ours serves the server: this one leaves its events alone', async () => {
    const { config } = database(), s = server();
    await look(s, [planned('a', 0)]);
    config.length = 0;
    global.botManager = { getClientForGuild: () => ({ other: true }) };
    try { assert.equal(await cancelLeftovers(s.client), 0); } finally { delete global.botManager; }
    assert.equal(s.open().length, 1);
});

test('Discord away: nothing is taken for deleted', async () => {
    const { rows } = database(), s = server();
    await look(s, [planned('a', 0)]);
    s.guild.away = true;
    assert.equal(await look(s, []), null);
    assert.deepEqual([rows[0].removed, s.open().length], [0, 1]);
});

test('titles: fancy letters become plain, long ones are cut, none is no gap, and no end gets one', () => {
    assert.equal(eventOf(planned('a', 0, '𝓒𝓸𝔃𝔂  night'), 'zoe').name, 'zoe: Cozy night');
    assert.equal([...eventOf(planned('a', 0, 'x'.repeat(140)), 'zoe').name].length, 100);
    const none = eventOf({ id: 'custom:2026-12-31', title: '', start_time: at(0), end_time: null, category: null }, 'zoe');
    assert.deepEqual([none.name, none.end - none.start, none.description], ['zoe on Twitch', 2 * HOUR, "From zoe's stream schedule. This event changes with it."]);
});

test('the post in the channel does not wait for the events', async () => {
    database({ schedule_hash: null, last_message_id: null });
    const s = server(), m = new TwitchScheduleManager(s.client);
    m.getPlannedStreams = async () => ({ answered: true, segments: [planned('a', 0)], more: false });
    let go;
    s.guild.scheduledEvents.fetch = () => new Promise((r) => { go = () => r(new Map()); });
    await m.syncSchedule({ id: 1, guild_id: G, streamer_id: 3, username: 'juniper_plays', platform_user_id: '42', schedule_source: 'twitch', schedule_hash: null });
    await new Promise((r) => setImmediate(r));
    go();
    await settled();
    assert.equal(s.open().length, 1);
});
