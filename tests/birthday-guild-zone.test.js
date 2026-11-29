import test from 'node:test';
import assert from 'node:assert/strict';
import {
    birthdayZone, dateInZone, daysUntilBirthday, candidateDates, birthdaysDue, upcomingCardsDue, signingLine,
} from '../core/birthday-helpers.js';

/*
 * Birthdays follow each server's own time zone (Core settings, guild_settings.timezone). A server
 * that never set one keeps the old fixed zone, New York.
 */

test('the zone is the server\'s setting, else New York', () => {
    assert.equal(birthdayZone('America/Los_Angeles'), 'America/Los_Angeles');
    assert.equal(birthdayZone('UTC-7'), 'UTC-7');
    assert.equal(birthdayZone(null), 'America/New_York');
    assert.equal(birthdayZone(''), 'America/New_York');
    assert.equal(birthdayZone('Not/AZone'), 'America/New_York');
    assert.equal(birthdayZone('UTC+99'), 'America/New_York');
});

test('the date is the server\'s local date, IANA or legacy offset', () => {
    // 23:30 Pacific on the 28th is already the 29th in UTC and New York.
    const late = new Date('2026-11-29T07:30:00Z');
    assert.deepEqual(dateInZone('America/Los_Angeles', late), { year: 2026, month: 11, day: 28 });
    assert.deepEqual(dateInZone('America/New_York', late), { year: 2026, month: 11, day: 29 });
    assert.deepEqual(dateInZone('America/Los_Angeles', new Date('2026-11-29T08:00:00Z')), { year: 2026, month: 11, day: 29 });
    assert.deepEqual(dateInZone('UTC-8', late), { year: 2026, month: 11, day: 28 });
    assert.deepEqual(dateInZone('UTC+5:30', new Date('2026-11-28T18:30:00Z')), { year: 2026, month: 11, day: 29 });
    // Daylight saving: 07:30 UTC in July is 00:30 PDT.
    assert.deepEqual(dateInZone('America/Los_Angeles', new Date('2026-07-05T07:30:00Z')), { year: 2026, month: 7, day: 5 });
});

test('days until the next celebration', () => {
    const today = { year: 2026, month: 11, day: 28 };
    assert.equal(daysUntilBirthday(11, 28, today), 0);
    assert.equal(daysUntilBirthday(12, 3, today), 5);
    assert.equal(daysUntilBirthday(12, 12, today), 14);
    assert.equal(daysUntilBirthday(11, 27, today), 364);
    // 29 February is celebrated on the 28th in 2027.
    assert.equal(daysUntilBirthday(2, 29, { year: 2027, month: 2, day: 1 }), 27);
    assert.equal(daysUntilBirthday(2, 29, { year: 2028, month: 2, day: 1 }), 28);
    // Across New Year.
    assert.equal(daysUntilBirthday(1, 2, { year: 2026, month: 12, day: 30 }), 3);
});

test('candidate dates cover every zone on earth for the range asked', () => {
    const now = new Date('2026-11-28T12:00:00Z'); // 28th in UTC; 27th nowhere, 29th in UTC+12 and up
    const today = candidateDates(now, 0, 0).map(d => `${d.month}/${d.day}`);
    assert.ok(today.includes('11/28') && today.includes('11/29'), today.join(','));
    const lateUtc = new Date('2026-11-28T23:00:00Z'); // still the 28th at UTC-12
    assert.ok(candidateDates(lateUtc, 0, 0).some(d => d.month === 11 && d.day === 28));
    // 28 February 2027 also stands for the 29th.
    assert.ok(candidateDates(new Date('2027-02-28T12:00:00Z'), 0, 0).some(d => d.month === 2 && d.day === 29));
    const ahead = candidateDates(now, 1, 14).map(d => `${d.month}/${d.day}`);
    assert.ok(ahead.includes('12/12') && ahead.includes('11/29'), ahead.join(','));
});

test('a birthday is due at midnight in its own server\'s zone, once per date', () => {
    const zoneOf = g => ({ pac: 'America/Los_Angeles', ny: 'America/New_York' })[g];
    const rows = [
        { user_id: 'a', guild_id: 'pac', month: 11, day: 29, last_announced: null },
        { user_id: 'b', guild_id: 'ny', month: 11, day: 29, last_announced: null },
        { user_id: 'c', guild_id: 'ny', month: 11, day: 29, last_announced: '2026-11-29' },
        { user_id: 'd', guild_id: 'ny', month: 11, day: 29, last_announced: '2025-11-29' },
    ];
    // 05:30 UTC on the 29th: New York's 00:30 on the 29th, Pacific's 21:30 on the 28th.
    const due = birthdaysDue(rows, zoneOf, new Date('2026-11-29T05:30:00Z'));
    assert.deepEqual(due.map(r => [r.user_id, r.dayIso]), [['b', '2026-11-29'], ['d', '2026-11-29']]);
    // 08:15 UTC: Pacific has reached the 29th too.
    const later = birthdaysDue(rows, zoneOf, new Date('2026-11-29T08:15:00Z'));
    assert.deepEqual(later.map(r => r.user_id), ['a', 'b', 'd']);
    // Due rows carry the local date, so the age comes from the server's year, not the UTC one.
    const nye = birthdaysDue([{ user_id: 'e', guild_id: 'pac', month: 12, day: 31, last_announced: null }], zoneOf,
        new Date('2027-01-01T03:00:00Z'));
    assert.deepEqual(nye.map(r => r.today), [{ year: 2026, month: 12, day: 31 }]);
});

test('29 February is due on the 28th in a common year, in the server\'s zone', () => {
    const due = birthdaysDue([{ user_id: 'f', guild_id: 'pac', month: 2, day: 29, last_announced: null }],
        () => 'America/Los_Angeles', new Date('2027-02-28T09:00:00Z'));
    assert.deepEqual(due.map(r => r.dayIso), ['2027-02-28']);
});

test('a card opens 1 to 14 days before, counted on the server\'s local date', () => {
    const zoneOf = () => 'America/Los_Angeles';
    const rows = [
        { user_id: 'q', guild_id: 'pac', month: 12, day: 3 },   // 5 days
        { user_id: 'r', guild_id: 'pac', month: 12, day: 12 },  // 14 days
        { user_id: 's', guild_id: 'pac', month: 12, day: 13 },  // 15: not yet
        { user_id: 't', guild_id: 'pac', month: 11, day: 28 },  // today: too late for a card
    ];
    // 06:00 UTC on the 29th is still the 28th in Pacific.
    const due = upcomingCardsDue(rows, zoneOf, new Date('2026-11-29T06:00:00Z'));
    assert.deepEqual(due.map(r => [r.user_id, r.daysUntil]), [['q', 5], ['r', 14]]);
});

test('the signing post says how many days are actually left', () => {
    assert.equal(signingLine('Qhai', 5), '**Qhai**\'s birthday is in 5 days!');
    assert.equal(signingLine('Qhai', 1), '**Qhai**\'s birthday is tomorrow!');
    assert.equal(signingLine('Qhai', 14), '**Qhai**\'s birthday is in 14 days!');
});
