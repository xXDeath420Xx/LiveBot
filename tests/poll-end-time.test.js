import test from 'node:test';
import assert from 'node:assert/strict';
import { toEndDate } from '../core/poll-end-time.js';

// What the bot bridge does to every argument: a JSON round trip.
const overBridge = (v) => JSON.parse(JSON.stringify([v]))[0];

test('an end time sent over the bot bridge (ISO string) is accepted', () => {
    const sent = new Date('2026-11-26T18:30:00.000Z');
    const got = toEndDate(overBridge(sent));
    assert.ok(got instanceof Date);
    assert.equal(got.getTime(), sent.getTime());
});

test('a Date and epoch ms are accepted as they are', () => {
    const d = new Date('2026-11-26T18:30:00.000Z');
    assert.equal(toEndDate(d), d);
    assert.equal(toEndDate(d.getTime()).getTime(), d.getTime());
});

test('anything that is not a date gives an Invalid Date', () => {
    for (const bad of ['not a date', '', {}, [], true]) {
        assert.ok(Number.isNaN(toEndDate(bad).getTime()), JSON.stringify(bad));
    }
});
