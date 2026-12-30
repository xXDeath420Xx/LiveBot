import './fixtures/test-log-dir.js';
import { inServers } from './fixtures/in-servers.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { miniDb } from './fixtures/mini-sql.js';
import pool from '../utils/db.js';
import EventScheduleManager from '../core/event-schedule-manager.js';
import { dayStarts, eventColumns, eventForm, materializeWeek, saveEvent, weekStartFor } from '../core/event-schedule-helpers.js';
import { readEventInput } from '../dashboard/routes/features/event-schedule.js';
import { handleAdd } from '../commands/community/engage-events-handler.js';

/*
 * The event schedule: a change on the page reaches the post (title, message, channel, layout), an empty week has no old
 * picture, staff can change and remove events, and everything runs on the server's clock.
 */
const G = '100000000000000001', OLD = '200000000000000001', NEW = '200000000000000002', ANN = '300000000000000001', BOB = '300000000000000002';
const TZ = 'America/Toronto';
const iso = (ms) => new Date(ms).toISOString();

// ── the clock ───────────────────────────────────────────────────────────────────────────────

test('a weekly event keeps its time on the server\'s clock when the clocks change', () => {
    const at = (when) => {
        const event = { title: 'Raid night', ...eventColumns({ weekly: true, dow: 2, time: { hh: 19, mm: 0 }, minutes: 90 }, TZ) };
        const [seg] = materializeWeek([event], weekStartFor(new Date(when), TZ), TZ);
        return [iso(seg.start), iso(seg.end)];
    };
    assert.deepEqual(at('2026-07-01T12:00:00Z'), ['2026-06-30T23:00:00.000Z', '2026-07-01T00:30:00.000Z']);
    assert.deepEqual(at('2026-12-30T12:00:00Z'), ['2026-12-30T00:00:00.000Z', '2026-12-30T01:30:00.000Z']);
});

test('an event from before (its time is UTC) stands at the right moment on the server\'s days', () => {
    const old = { title: 'Old', recurrence: 'weekly', recur_dow: 1, recur_start_min: 0, recur_end_min: 260 };   // Monday 00:00 UTC
    const [seg, ...more] = materializeWeek([old], weekStartFor(new Date('2026-12-29T12:00:00Z'), TZ), TZ);
    assert.equal(iso(seg.start), '2026-12-28T00:00:00.000Z');
    assert.equal(more.length, 0);
    assert.deepEqual(eventForm(old, TZ, new Date('2026-12-29T12:00:00Z')), { weekly: true, date: null, dow: 0, time: '19:00', minutes: 260 });
    // East of Greenwich too, where the server's week starts before UTC's.
    assert.equal(iso(materializeWeek([old], weekStartFor(new Date('2026-12-29T12:00:00Z'), 'Australia/Brisbane'), 'Australia/Brisbane')[0].start), '2026-12-28T00:00:00.000Z');
});

test('an event without a time fills its own day, and a day is a day when the clocks change', () => {
    const week = weekStartFor(new Date('2026-03-10T12:00:00Z'), TZ);   // clocks go forward on Sunday 8 March
    const days = dayStarts(week, TZ);
    assert.equal(days[1] - days[0], 23 * 3600_000);
    const once = eventColumns({ weekly: false, date: { year: 2026, month: 3, day: 9 } }, TZ);
    const weekly = eventColumns({ weekly: true, dow: 6 }, TZ);
    const segs = materializeWeek([{ title: 'a', ...once, start_time: `${once.start_time.replace(' ', 'T')}Z` }, { title: 'b', ...weekly }], week, TZ);
    assert.deepEqual(segs.map((s) => [days.indexOf(s.start), days.indexOf(s.end)]), [[1, 2], [6, 7]]);
});

test('a date without a year is the next such date; what a form shows is what it saved', () => {
    const now = new Date('2026-12-29T18:00:00Z');
    assert.equal(eventColumns({ date: { month: 1, day: 3 }, time: { hh: 20, mm: 0 }, minutes: 60 }, TZ, now).start_time, '2027-01-04 01:00:00');
    assert.equal(eventColumns({ date: { month: 12, day: 29 }, time: { hh: 9, mm: 0 }, minutes: 60 }, TZ, now).start_time, '2026-12-29 14:00:00', 'today stays today');
    const cols = eventColumns({ date: { year: 2027, month: 7, day: 1 }, time: { hh: 23, mm: 30 }, minutes: 120 }, TZ, now);
    assert.deepEqual(eventForm({ ...cols, start_time: `${cols.start_time.replace(' ', 'T')}Z`, end_time: `${cols.end_time.replace(' ', 'T')}Z` }, TZ, now), { weekly: false, date: '2027-07-01', dow: null, time: '23:30', minutes: 120 });
});

test('before the migration a weekly time is stored as UTC, as it always was', async () => {
    const wrote = [];
    const db = { execute: async (sql, params) => { if (/recur_tz/.test(sql)) throw Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR' }); wrote.push([sql, params]); return [{ affectedRows: 1 }]; } };
    await saveEvent(db, { guildId: G, userId: ANN, title: 'x', ...eventColumns({ weekly: true, dow: 2, time: { hh: 21, mm: 0 }, minutes: 60 }, 'Asia/Tokyo') });
    const cols = /source, ([^)]+)\)/.exec(wrote[0][0])[1].split(', ');
    const row = Object.fromEntries(cols.map((c, i) => [c, wrote[0][1][i + 2]]));
    assert.deepEqual([row.recur_dow, row.recur_start_min, row.recur_end_min], [2, 12 * 60, 13 * 60]);
});

test('/engage events add reads the time on the server\'s clock', async () => {
    const real = pool.execute;
    let stored;
    pool.execute = async (sql, params) => {
        if (/FROM guild_settings/.test(sql)) return [[{ timezone: TZ }]];
        if (/^INSERT INTO event_schedule_events/.test(sql)) stored = Object.fromEntries(/source, ([^)]+)\)/.exec(sql)[1].split(', ').map((c, i) => [c, params[i + 2]]));
        return [{ affectedRows: 1 }];
    };
    const options = { title: 'Raid', time: '19:30', recurrence: 'weekly', day: '2' };
    const said = [];
    const interaction = { guild: { id: G }, user: { id: ANN }, deferReply: async () => {}, reply: async (m) => said.push(m.content), editReply: async (m) => said.push(m.content), options: { getString: (n) => options[n] ?? null, getInteger: () => null } };
    try {
        await handleAdd(interaction);
        assert.deepEqual([stored.recur_dow, stored.recur_start_min, stored.recur_tz], [2, 19 * 60 + 30, TZ]);
        assert.equal(said.pop(), 'Added **Raid**: every Tuesday at 19:30 (America/Toronto).');
        Object.assign(options, { recurrence: 'once', time: '25:00' });
        await handleAdd(interaction);
        assert.match(said.pop(), /24-hour clock/);
        Object.assign(options, { time: null, date: '02-30' });
        await handleAdd(interaction);
        assert.match(said.pop(), /Invalid date/);
    } finally { pool.execute = real; }
});

// ── the post ────────────────────────────────────────────────────────────────────────────────

function board({ mode = 'combined', events, posts = [], tz = 'UTC' } = {}) {
    const db = miniDb({
        event_schedule_config: [{ guild_id: G, is_enabled: 1, mode, channel_id: OLD, title: 'Week', custom_message: null, force_refresh: 0 }],
        event_schedule_categories: [{ id: 1, guild_id: G, name: 'Streams', emoji: null, color: '#fff', sort_order: 0 }],
        event_schedule_events: events || [{ id: 1, guild_id: G, user_id: ANN, category_id: 1, title: 'Raid', recurrence: 'weekly', recur_dow: 2, recur_start_min: 600, recur_end_min: 660, all_day: 0 }],
        event_schedule_posts: posts,
    }, { ids: { event_schedule_posts: 'id' } });
    const log = [];
    let n = 0;
    const channel = (id) => {
        const messages = new Map();
        return { id, isTextBased: () => true, seen: messages,
            send: async (m) => { const msg = { id: `m${++n}`, now: m, edit: async (x) => { log.push(['edit', id, msg.id]); msg.now = x; }, delete: async () => { log.push(['delete', id, msg.id]); messages.delete(msg.id); } }; messages.set(msg.id, msg); log.push(['send', id, msg.id]); return msg; },
            messages: { fetch: async (mid) => { if (!messages.has(mid)) throw new Error('Unknown Message'); return messages.get(mid); } } };
    };
    const channels = { [OLD]: channel(OLD), [NEW]: channel(NEW) };
    const drawn = [];
    const client = inServers({ channels: { fetch: async (id) => { if (!channels[id]) throw new Error('Unknown Channel'); return channels[id]; } } });
    const make = () => new EventScheduleManager(client, { db, render: async (model) => { drawn.push(model); return Buffer.from('png'); }, now: () => new Date('2026-12-29T18:00:00Z') });
    const config = db.tables.event_schedule_config[0];
    const sync = async (manager = make()) => {
        const real = pool.execute;
        pool.execute = async (sql) => [/FROM guild_settings/.test(sql) ? [{ timezone: tz }] : []];
        try { await manager.syncGuild(G); } finally { pool.execute = real; }
    };
    const save = async (change) => { Object.assign(config, change, { force_refresh: 1 }); await sync(); };   // what the page does
    return { db, log, channels, drawn, sync, save, make, config, posts: db.tables.event_schedule_posts, events: db.tables.event_schedule_events };
}

test('a new title, message or channel reaches the post at once; without a change nothing is edited', async () => {
    const b = board();
    await b.sync();
    await b.sync();
    assert.deepEqual(b.log, [['send', OLD, 'm1']]);
    await b.save({ title: 'New week', custom_message: 'See you there' });
    assert.deepEqual(b.log.at(-1), ['edit', OLD, 'm1']);
    assert.equal(b.drawn.at(-1).title, 'New week');
    const now = b.channels[OLD].seen.get('m1').now;
    assert.equal(now.content, 'See you there');
    assert.deepEqual(now.attachments, [], 'the earlier picture is taken off, or the post would have two');
    await b.save({ channel_id: NEW });
    assert.deepEqual(b.log.slice(-2), [['send', NEW, 'm2'], ['delete', OLD, 'm1']]);
    assert.deepEqual(b.posts.map((p) => [p.channel_id, p.last_message_id]), [[NEW, 'm2']]);
});

test('a changed event waits for more changes, then the post is edited once', async () => {
    const b = board();
    await b.sync();
    b.events[0].title = 'Raid night';
    await b.sync();
    await b.sync();
    assert.equal(b.log.length, 1);
    b.posts[0].change_detected_at = new Date(Date.now() - 11 * 60_000);
    await b.sync();
    await b.sync();
    await b.sync();
    assert.deepEqual(b.log, [['send', OLD, 'm1'], ['edit', OLD, 'm1']], 'one post and one row, not a new row and another edit every five minutes');
    assert.equal(b.posts.length, 1);
});

test('when the last event is gone the picture goes too', async () => {
    const b = board();
    await b.sync();
    b.events.length = 0;
    await b.save({});
    const now = b.channels[OLD].seen.get('m1').now;
    assert.deepEqual([now.content, now.files, now.attachments], ['No events this week.', [], []]);
    const drawn = b.drawn.length;
    await b.sync();
    assert.equal(b.drawn.length, drawn);
});

test('a timetable for each member: it goes with their last event, and with the layout', async () => {
    const event = (id, user_id) => ({ id, guild_id: G, user_id, category_id: null, title: 'Stream', recurrence: 'weekly', recur_dow: 3, recur_start_min: 0, recur_end_min: 60, all_day: 0 });
    const b = board({ mode: 'per_user', events: [event(1, ANN), event(2, BOB), event(3, BOB)] });
    await b.sync();
    assert.deepEqual(b.posts.map((p) => p.user_id), [ANN, BOB]);
    assert.deepEqual(b.channels[OLD].seen.get('m1').now.allowedMentions, { parse: [] }, 'naming the member does not ping them');
    b.events.shift();
    await b.sync();
    assert.deepEqual(b.log.at(-1), ['delete', OLD, 'm1']);
    assert.deepEqual(b.posts.map((p) => p.user_id), [BOB]);
    await b.save({ mode: 'combined' });
    assert.deepEqual(b.posts.map((p) => [p.user_id, p.last_message_id]), [[null, 'm3']]);
    assert.deepEqual([...b.channels[OLD].seen.keys()], ['m3']);
});

test('a refresh asked for once runs once, whichever process gets to it first', async () => {
    const b = board();
    await b.sync();
    b.config.force_refresh = 1;
    await Promise.all([b.sync(b.make()), b.sync(b.make())]);
    assert.equal(b.log.filter(([what]) => what === 'edit').length, 1);
    assert.equal(b.config.force_refresh, 0);
});

test('the picture names the time zone and marks today on the server\'s clock', async () => {
    const b = board({ tz: 'Pacific/Auckland' });
    await b.sync();
    const [model] = b.drawn;
    assert.equal(model.weekDays.findIndex((d) => d.isToday), 3, 'Tuesday 18:00 UTC is Wednesday in Auckland');
    assert.deepEqual([model.weekDays[0].date, model.weekDays[3].date], ['12/27', '12/30']);
    assert.match(model.timestampLabel, /^Dec 30, 07:00 GMT\+13$/);
    assert.match(model.footer, /Pacific\/Auckland/);
    assert.equal(model.sections[0].items[0].timeLabel, '23:00 · 1h');
});

// ── the page ────────────────────────────────────────────────────────────────────────────────

test('what staff type for an event is checked', () => {
    assert.match(readEventInput({ title: ' ' }).error, /title/);
    assert.match(readEventInput({ title: 'x', time: '7pm' }).error, /24-hour/);
    assert.match(readEventInput({ title: 'x', date: '2026-02-30' }).error, /date/);
    assert.match(readEventInput({ title: 'x', weekly: true, dow: '7' }).error, /day/);
    assert.match(readEventInput({ title: 'x', time: '7:00', minutes: 0, date: '2026-02-03' }).error, /length/i);
    assert.deepEqual(readEventInput({ title: ' Raid ', emoji: '', category_id: '4', weekly: true, dow: '2', time: '19:30', minutes: 90 }),
        { title: 'Raid', emoji: null, category: 4, weekly: true, dow: 2, date: null, time: { hh: 19, mm: 30 }, minutes: 90 });
    assert.deepEqual(readEventInput({ title: 'x', date: '2027-01-03', time: '' }).date, { year: 2027, month: 1, day: 3 });
});

test('the page can change and remove events, and every save draws the post again', () => {
    const route = fs.readFileSync(new URL('../dashboard/routes/features/event-schedule.js', import.meta.url), 'utf8');
    for (const [verb, at] of [['post', '/event-schedule/config'], ['delete', '/event-schedule/category/:id'], ['put', '/event-schedule/event/:id'], ['delete', '/event-schedule/event/:id']]) {
        const i = route.indexOf(`router.${verb}('${at}'`);
        assert.ok(i > 0, `${verb} ${at}`);
        const next = route.indexOf('router.', i + 10);
        assert.match(route.slice(i, next < 0 ? undefined : next), /refresh\(guildId\)/, at);
    }
});
