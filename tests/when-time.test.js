import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWhen, nextRepeat, resolveZone, formatIn } from '../core/timezone-manager.js';

/* A time as people write it: /my remind and the Your tools page (core/personal-tools.js). */

const now = new Date('2026-12-29T21:30:00Z');   // 22:30 in Berlin, 16:30 in New York
const berlin = (text) => parseWhen(text, { zone: 'Europe/Berlin', now });
const at = (r) => r.at?.toISOString().slice(0, 16) ?? r.problem;

test('from now: exact, and no time zone is needed', () => {
    const from = (text) => { const r = parseWhen(text, { now }); return r.at ? (r.at - now) / 60_000 : r.problem; };
    assert.deepEqual(['2h', '90m', '1h30m', '1h 30m', 'in 2 hours', 'in 1 day and 2 hours', '3 days', '1w', '0.5h', '1,5 h', 'in half an hour'].map(from),
        [120, 90, 90, 90, 120, 1560, 4320, 10080, 30, 90, 30]);
    assert.equal(from('0m'), 'past');
});

test('on the clock: in the person\'s own zone, today or the next time it comes', () => {
    const ny = (text) => at(parseWhen(text, { zone: 'America/New_York', now }));
    assert.equal(at(berlin('8pm')), '2026-12-30T19:00', 'eight has passed in Berlin: tomorrow');
    assert.equal(ny('8pm'), '2026-12-30T01:00', 'and is still to come in New York');
    assert.equal(at(berlin('tomorrow 8pm')), '2026-12-30T19:00');
    assert.equal(at(berlin('friday 18:30')), '2027-01-01T17:30');
    assert.equal(at(berlin('on 5 January at 9am')), '2027-01-05T08:00');
    assert.equal(at(berlin('31.12.2026 23:30')), '2026-12-31T22:30');
    assert.equal(at(berlin('2026-12-30T20:00')), '2026-12-30T19:00', 'what a date field on the page sends');
    assert.equal(at(berlin('8pm UTC')), '2026-12-30T20:00', 'a zone in the text wins');
});

test('a day without a time is nine in the morning; words for a time of day keep their time', () => {
    assert.equal(at(berlin('tomorrow')), '2026-12-30T08:00');
    assert.equal(at(berlin('friday')), '2027-01-01T08:00');
    assert.equal(formatIn(berlin('tomorrow evening').at, 'Europe/Berlin', '24').slice(-9), '20:00 CET');
    assert.match(formatIn(berlin('in 2 months').at, 'Europe/Berlin', '24'), /22:30 CET$/, 'from now: the same time of day');
});

test('a time after the clocks change is that time there', () => {
    assert.equal(at(berlin('5 April 9am')), '2027-04-05T07:00', 'summer time by then, winter time today');
});

test('it says why not, instead of guessing', () => {
    assert.equal(parseWhen('8pm', { now }).problem, 'zone');
    for (const text of ['banana', '', null, 'every day at 8', '8pm or 9pm', 'friday 10:00 - 12:00']) assert.equal(berlin(text).problem, 'unclear', String(text));
    assert.equal(berlin('2020-01-01 10:00').problem, 'past');
    assert.equal(berlin('2050-01-01').problem, 'far');
});

test('repeating days keep the time on the clock, also over a missed week and a clock change', () => {
    const zone = 'Europe/Berlin';
    const clock = (d) => formatIn(d, zone, '24').replace(/ CES?T$/, '');
    const start = new Date('2027-03-27T07:00:00Z');   // 8:00, the clocks go forward that night
    assert.equal(clock(nextRepeat(start, 86_400, { zone, now: start })), 'Sun, Mar 28 · 08:00');
    assert.equal(clock(nextRepeat(start, 86_400, { zone, now: new Date('2027-04-03T12:00:00Z') })), 'Sun, Apr 4 · 08:00', 'once, not seven times');
    assert.equal(clock(nextRepeat(start, 7 * 86_400, { zone, now: start })), 'Sat, Apr 3 · 08:00');
    assert.equal(nextRepeat(start, 3600, { now: new Date('2027-03-27T09:30:00Z') }).toISOString(), '2027-03-27T10:00:00.000Z');
});

test('a city names its zone', () => {
    assert.deepEqual(['Berlin', 'new york', 'tokyo', 'PST', 'Europe/Paris', 'europe/paris'].map(resolveZone),
        ['Europe/Berlin', 'America/New_York', 'Asia/Tokyo', 'America/Los_Angeles', 'Europe/Paris', 'Europe/Paris']);
    assert.match(resolveZone('buenos aires'), /Buenos_Aires$/);
    for (const text of ['atlantis', 'west', '', null]) assert.equal(resolveZone(text), null, String(text));
});
