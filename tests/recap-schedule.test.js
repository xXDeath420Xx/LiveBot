import test from 'node:test';
import assert from 'node:assert/strict';
import { recapTimes, recapAction, recapDay, recapHour, WEEK_MS } from '../core/recap-schedule.js';
import { resolveZone, zoneParts } from '../core/insights/insights-logic.js';

const UTC = resolveZone('UTC');
const at = (s) => Date.parse(s);
const iso = (ms) => new Date(ms).toISOString().slice(0, 16);

test('Sunday and midnight are kept, not turned into Monday and 9:00', () => {
    assert.deepEqual([recapDay({ day_of_week: 0 }), recapHour({ hour: 0 })], [0, 0]);
    assert.deepEqual([recapDay({ day_of_week: '6' }), recapHour({ hour: '23' })], [6, 23]);
    assert.deepEqual([recapDay({}), recapHour({ hour: null }), recapDay({ day_of_week: 9 }), recapHour({ hour: '' })], [1, 9, 1, 9]);
    // Wednesday 30 December 2026: the last Sunday midnight was the 27th, the next is 3 January.
    const t = recapTimes({ day_of_week: 0, hour: 0 }, UTC, at('2026-12-30T15:20:00Z'));
    assert.deepEqual([iso(t.last), iso(t.next)], ['2026-12-27T00:00', '2027-01-03T00:00']);
});

test('the scheduled hour itself counts as due, and next is a week later', () => {
    const c = { day_of_week: 1, hour: 9 };
    assert.equal(iso(recapTimes(c, UTC, at('2026-12-28T09:00:00Z')).last), '2026-12-28T09:00');
    assert.equal(iso(recapTimes(c, UTC, at('2026-12-28T08:59:59Z')).last), '2026-12-21T09:00');
    const t = recapTimes(c, UTC, at('2026-12-28T09:05:00Z'));
    assert.equal(t.next - t.last, WEEK_MS);
});

test("day and hour are the server's own, through clock changes and in half-hour zones", () => {
    const c = { day_of_week: 0, hour: 9 };
    for (const [tz, now, want] of [
        ['America/New_York', '2026-12-29T12:00:00Z', '2026-12-27T14:00'],
        ['Asia/Kolkata', '2026-12-29T12:00:00Z', '2026-12-27T03:30'],
        ['UTC-7', '2026-12-29T12:00:00Z', '2026-12-27T16:00'],
        ['Europe/London', '2026-04-01T12:00:00Z', '2026-03-29T08:00'],      // clocks went forward that morning
    ]) assert.equal(iso(recapTimes(c, resolveZone(tz), at(now)).last), want, tz);
    // 2:00 did not exist in New York on 8 March 2026: the recap goes out at 3:00 rather than skipping a week.
    const gap = recapTimes({ day_of_week: 0, hour: 2 }, resolveZone('America/New_York'), at('2026-03-08T20:00:00Z'));
    assert.equal(iso(gap.last), '2026-03-08T07:00');
    assert.equal(zoneParts(gap.last, resolveZone('America/New_York')).hour, 3);
});

test('switching it on waits for the chosen day; then one post a week', () => {
    const c = { day_of_week: 5, hour: 18 };                                   // Friday 18:00
    const wed = at('2026-12-30T10:00:00Z');
    const first = recapAction(c, UTC, wed);
    assert.deepEqual([first.action, iso(first.due), iso(first.next)], ['start', '2026-12-25T18:00', '2027-01-01T18:00']);
    const on = { ...c, last_posted_at: new Date(first.due) };
    assert.equal(recapAction(on, UTC, wed).action, 'wait');
    const due = recapAction(on, UTC, at('2027-01-01T18:05:00Z'));
    assert.deepEqual([due.action, iso(due.due)], ['post', '2027-01-01T18:00']);
    assert.equal(recapAction({ ...on, last_posted_at: new Date(due.due) }, UTC, at('2027-01-01T19:05:00Z')).action, 'wait');
});
