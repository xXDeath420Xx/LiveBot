// When a Question of the Day channel posts, and what the page says about it (core/qotd-schedule.js). Pure: rows in, times out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeDays, isValidTimeZone, nextPostAt, normaliseTime, parseDays, scheduleText, shouldPost, whenText } from '../core/qotd-schedule.js';

const qotw = { enabled: 1, schedule_type: 'weekly', schedule_days: '["monday"]', schedule_time: '09:30:00',
    timezone: 'America/Los_Angeles', last_posted_at: null };
const daily = { enabled: 1, schedule_type: 'daily', schedule_time: '09:00:00', timezone: 'UTC', last_posted_at: null };
const at = (s) => new Date(s);
const iso = (d) => d?.toISOString().slice(0, 16) ?? null;

test('weekly posts at local time on the chosen day only', () => {
    assert.equal(shouldPost(qotw, at('2026-11-09T17:25:00Z')), false);
    assert.equal(shouldPost(qotw, at('2026-11-09T17:30:00Z')), true);
    assert.equal(shouldPost(qotw, at('2026-11-08T17:30:00Z')), false);           // Sunday
    assert.equal(shouldPost(qotw, at('2027-06-07T16:30:00Z')), true);            // PDT
});

test('weekly posts once per day, even after UTC midnight', () => {
    const posted = { ...qotw, last_posted_at: '2026-11-09T17:30:02Z' };
    assert.equal(shouldPost(posted, at('2026-11-09T17:35:00Z')), false);
    assert.equal(shouldPost(posted, at('2026-11-10T07:55:00Z')), false);
    assert.equal(shouldPost(posted, at('2026-11-16T17:30:00Z')), true);
});

test('daily uses the channel timezone and calendar days (no 5-minute drift)', () => {
    const ny = { enabled: 1, schedule_type: 'daily', schedule_time: '12:00:00', timezone: 'America/New_York',
        last_posted_at: '2026-11-07T23:25:03Z' };
    assert.equal(shouldPost(ny, at('2026-11-08T16:55:00Z')), false);
    assert.equal(shouldPost(ny, at('2026-11-08T17:00:00Z')), true);
    assert.equal(shouldPost({ ...daily, last_posted_at: '2026-11-07T09:05:00Z' }, at('2026-11-08T09:00:00Z')), true);
});

test('unknown timezone falls back to UTC; numeric and CSV days parse', () => {
    assert.equal(shouldPost({ ...daily, timezone: 'Mars/Base' }, at('2026-11-08T09:00:00Z')), true);
    assert.equal(iso(nextPostAt({ ...daily, timezone: 'Mars/Base' }, at('2026-11-08T08:00:00Z'))), '2026-11-08T09:00');
    assert.equal(shouldPost({ ...qotw, schedule_days: '1' }, at('2026-11-09T17:30:00Z')), true);
    assert.equal(shouldPost({ ...qotw, schedule_days: 'monday,thursday' }, at('2026-11-12T17:30:00Z')), true);
});

test('days and times parse from what people type', () => {
    assert.deepEqual(parseDays('mon,thurs'), ['monday', 'thursday']);
    assert.deepEqual(parseDays('Mondays tues'), ['monday', 'tuesday']);
    assert.deepEqual(parseDays(['friday', 'sun']), ['sunday', 'friday']);
    assert.deepEqual(parseDays('3'), ['wednesday']);
    assert.deepEqual(parseDays('someday'), []);
    assert.equal(describeDays(['monday', 'thursday']), 'Monday and Thursday');
    assert.equal(normaliseTime('9:30'), '09:30:00');
    assert.equal(normaliseTime('25:00'), null);
    assert.deepEqual([isValidTimeZone('Europe/Berlin'), isValidTimeZone('UTC-7'), isValidTimeZone(''), isValidTimeZone(null)], [true, false, false, false]);
});

test('a channel added in the evening does not get this morning\'s question', () => {
    // Added at 17:47 with "every day, 09:00": it was asked at 17:50 once.
    const added = { ...daily, created_at: '2026-12-29T17:47:00Z' };
    assert.equal(shouldPost(added, at('2026-12-29T17:50:00Z')), false);
    assert.equal(iso(nextPostAt(added, at('2026-12-29T17:50:00Z'))), '2026-12-30T09:00');
    assert.equal(shouldPost(added, at('2026-12-30T09:00:00Z')), true);
    // Added before today's time: it comes today.
    const early = { ...daily, created_at: '2026-12-29T08:10:00Z' };
    assert.equal(iso(nextPostAt(early, at('2026-12-29T08:11:00Z'))), '2026-12-29T09:00');
    assert.equal(shouldPost(early, at('2026-12-29T09:00:00Z')), true);
    // The day is the channel's own: 23:30 in UTC is the next morning in Tokyo, after its 08:00.
    const tokyo = { ...daily, schedule_time: '08:00:00', timezone: 'Asia/Tokyo', created_at: '2026-12-29T23:30:00Z' };
    assert.equal(shouldPost(tokyo, at('2026-12-29T23:35:00Z')), false);
    assert.equal(iso(nextPostAt(tokyo, at('2026-12-29T23:35:00Z'))), '2026-12-30T23:00');
    // An interval counts from there too.
    const hours = { enabled: 1, schedule_type: 'custom', custom_interval_minutes: 360, created_at: '2026-12-29T17:47:00Z' };
    assert.equal(shouldPost(hours, at('2026-12-29T17:50:00Z')), false);
    assert.equal(iso(nextPostAt(hours, at('2026-12-29T17:50:00Z'))), '2026-12-29T23:47');
});

test('another time, or switched on again: the next time counts, not one that is over', () => {
    const old = { ...daily, created_at: '2026-01-01T00:00:00Z', last_posted_at: '2026-12-28T09:00:03Z' };
    // Moved at 10:00 from 11:00 to 09:30: that is over for today.
    const moved = { ...old, schedule_time: '09:30:00', schedule_set_at: '2026-12-29T10:00:00Z' };
    assert.equal(shouldPost(moved, at('2026-12-29T10:05:00Z')), false);
    assert.equal(iso(nextPostAt(moved, at('2026-12-29T10:05:00Z'))), '2026-12-30T09:30');
    // Moved to a time that is still to come today.
    const later = { ...old, schedule_time: '15:00:00', schedule_set_at: '2026-12-29T10:00:00Z' };
    assert.equal(iso(nextPostAt(later, at('2026-12-29T10:05:00Z'))), '2026-12-29T15:00');
    assert.equal(shouldPost(later, at('2026-12-29T15:00:00Z')), true);
    // An interval that was paused for a week starts again from the moment it was switched on.
    const hours = { enabled: 1, schedule_type: 'custom', custom_interval_minutes: 60, last_posted_at: '2026-12-20T09:00:00Z', schedule_set_at: '2026-12-29T10:00:00Z' };
    assert.equal(shouldPost(hours, at('2026-12-29T10:05:00Z')), false);
    assert.equal(iso(nextPostAt(hours, at('2026-12-29T10:05:00Z'))), '2026-12-29T11:00');
});

test('what was missed because the bot was away is made up the same day, once', () => {
    const row = { ...daily, created_at: '2026-01-01T00:00:00Z', schedule_set_at: '2026-12-27T18:00:00Z', last_posted_at: '2026-12-28T09:00:03Z' };
    assert.equal(shouldPost(row, at('2026-12-29T11:40:00Z')), true, 'the bot was away at 09:00');
    assert.equal(shouldPost({ ...row, last_posted_at: '2026-12-29T11:40:02Z' }, at('2026-12-29T11:45:00Z')), false);
    assert.equal(shouldPost(row, at('2026-12-30T08:55:00Z')), false, 'the day after waits for its own time');
    // Rows from before migration 705 know no schedule_set_at: the day they were added counts, and it is long over.
    assert.equal(shouldPost({ ...row, schedule_set_at: undefined }, at('2026-12-29T11:40:00Z')), true);
});

test('next: off, weekly, across a clock change, and after a question that was asked early', () => {
    assert.equal(nextPostAt({ ...daily, enabled: 0 }, at('2026-12-29T08:00:00Z')), null);
    assert.equal(nextPostAt({ ...qotw, schedule_days: null }, at('2026-12-29T08:00:00Z')), null, 'no day, no question');
    assert.equal(nextPostAt({ ...daily, schedule_type: 'custom', custom_interval_minutes: null }, at('2026-12-29T08:00:00Z')), null);
    assert.equal(iso(nextPostAt(qotw, at('2026-11-10T17:30:00Z'))), '2026-11-16T17:30');
    // Berlin goes from UTC+1 to UTC+2 on 28 March 2027: 09:00 there is 08:00 UTC the day before and 07:00 UTC that day.
    const berlin = { ...daily, timezone: 'Europe/Berlin', last_posted_at: '2027-03-27T08:00:01Z' };
    assert.equal(iso(nextPostAt(berlin, at('2027-03-27T12:00:00Z'))), '2027-03-28T07:00');
    // 02:30 does not exist there that day: it comes with the first moment after.
    const gap = { ...berlin, schedule_time: '02:30:00', last_posted_at: '2027-03-27T01:30:01Z' };
    assert.deepEqual([shouldPost(gap, at('2027-03-28T00:55:00Z')), shouldPost(gap, at('2027-03-28T01:00:00Z'))], [false, true]);
    // Asked by hand at 07:00: that was the question of today.
    assert.equal(iso(nextPostAt({ ...daily, last_posted_at: '2026-12-29T07:00:00Z' }, at('2026-12-29T07:01:00Z'))), '2026-12-30T09:00');
});

test('nextPostAt and shouldPost agree on every quarter of an hour of two weeks', () => {
    const rows = [
        { ...daily, timezone: 'Europe/Berlin', schedule_time: '03:30:00' }, { ...daily, timezone: 'America/New_York', schedule_time: '00:00:00' },
        { ...qotw, schedule_days: '["sunday","wednesday"]', timezone: 'Asia/Kolkata' }, { enabled: 1, schedule_type: 'custom', custom_interval_minutes: 420 },
    ];
    for (const base of rows) {
        const row = { ...base, last_posted_at: '2027-03-20T12:00:00Z', created_at: '2027-01-01T00:00:00Z' };
        let next = nextPostAt(row, at('2027-03-20T12:00:00Z')), posts = 0;
        for (let t = +at('2027-03-20T12:00:00Z'); t < +at('2027-04-03T12:00:00Z'); t += 900_000) {
            const now = new Date(t), due = shouldPost(row, now);
            assert.equal(due, now >= next, `${row.timezone ?? 'every 7 hours'} at ${now.toISOString()}, said for ${next.toISOString()}`);
            if (due) { row.last_posted_at = now; next = nextPostAt(row, now); posts++; }
        }
        assert.ok(posts >= 4, `${posts} posts`);
    }
});

test('migration 705: every choice of days fits, the columns come once, and the history no longer goes with its channel', async () => {
    const { up, down } = await import('../migrations/705_qotd_schedule_start.js');
    const columns = new Map([['channel_id', 'varchar(20)'], ['schedule_days', 'varchar(50)']]), keys = new Set(['qotd_history_ibfk_1']), ran = [];
    const db = { async query(sql) {
        if (/^SHOW COLUMNS FROM qotd_channels/.test(sql)) return [[...columns].map(([Field, Type]) => ({ Field, Type }))];
        if (/KEY_COLUMN_USAGE/.test(sql)) return [[...keys].map((name) => ({ name }))];
        ran.push(sql);
        for (const [, name, type] of sql.matchAll(/(?:ADD|MODIFY) COLUMN (\w+) (\w+(?:\(\d+\))?)/g)) columns.set(name, type.toLowerCase());
        for (const [, name] of sql.matchAll(/DROP COLUMN (\w+)/g)) columns.delete(name);
        for (const [, name] of sql.matchAll(/DROP FOREIGN KEY `(\w+)`/g)) keys.delete(name);
        return [{}];
    } };
    await up(db);
    const width = Number(/\d+/.exec(columns.get('schedule_days'))[0]);
    assert.ok(JSON.stringify(parseDays('mon,tue,wed,thu,fri,sat,sun')).length <= width, 'all seven days');
    assert.deepEqual([[...columns.keys()].slice(2), [...keys], ran.length], [['schedule_set_at', 'deck_round_from'], [], 2]);
    await up(db);
    assert.equal(ran.length, 2, 'a second run changes nothing');
    await down(db);
    assert.deepEqual([...columns.keys()], ['channel_id', 'schedule_days']);
});

test('the words: when it comes, and how often', () => {
    const now = at('2026-12-29T21:30:00Z');   // a Tuesday, and Wednesday already in Berlin's clock from 23:00 UTC
    const say = (s, zone = 'UTC') => whenText(at(s), zone, now);
    assert.equal(say('2026-12-29T22:00:00Z'), 'today, 22:00');
    assert.equal(say('2026-12-29T22:00:00Z', 'Europe/Berlin'), 'today, 23:00');
    assert.equal(say('2026-12-29T23:30:00Z', 'Europe/Berlin'), 'tomorrow, 00:30');
    assert.equal(say('2027-01-01T09:00:00Z'), 'Friday, 09:00');
    assert.equal(say('2027-01-05T09:00:00Z'), 'Tuesday 5 January, 09:00', 'from a week on with the date');
    assert.equal(say('2026-12-29T21:30:00Z'), 'in a few minutes');
    assert.deepEqual([
        scheduleText(daily), scheduleText(qotw), scheduleText({ ...qotw, schedule_days: 'mon,tue,wed,thu,fri,sat,sun' }), scheduleText({ schedule_type: 'custom', custom_interval_minutes: 60 }),
        scheduleText({ schedule_type: 'custom', custom_interval_minutes: 360 }), scheduleText({ schedule_type: 'custom', custom_interval_minutes: 90 }),
    ], ['Every day at 09:00', 'Monday at 09:30', 'Every day at 09:30', 'Every hour', 'Every 6 hours', 'Every 90 minutes']);
});
