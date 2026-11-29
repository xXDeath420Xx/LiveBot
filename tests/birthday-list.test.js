import test from 'node:test';
import assert from 'node:assert/strict';
import { birthdayListPages, birthdayLine, escapeName, zoneLabel } from '../core/birthday-list.js';

const today = { year: 2026, month: 11, day: 28 };
const base = { days: 365, today, guildName: 'Member72’s Digital World', zone: 'America/Los_Angeles' };

test('names are safe for Discord markdown and cannot ping', () => {
    assert.equal(escapeName('ShadowNinja__XD'), 'ShadowNinja\\_\\_XD');
    assert.equal(escapeName('a*b~c`d|e[f]'), 'a\\*b\\~c\\`d\\|e\\[f\\]');
    assert.equal(escapeName('@everyone'), '@​everyone');
    assert.equal(escapeName('Qhai (goatboynfriends)'), 'Qhai (goatboynfriends)');
});

test('a line shows the day, the name, the age (never the birth year) and when', () => {
    assert.equal(birthdayLine({ day: 3, daysUntil: 5 }, 'Qhai'), '`03` **Qhai** · in 5 days');
    assert.equal(birthdayLine({ day: 24, year: 2004, turningAge: 23, daysUntil: 361 }, 'Ace'), '`24` **Ace** · turning 23 · in 361 days');
    assert.equal(birthdayLine({ day: 29, daysUntil: 1 }, 'X'), '`29` **X** · tomorrow');
    assert.equal(birthdayLine({ day: 28, daysUntil: 0 }, 'X'), '`28` **X** · 🎉 **today**');
    assert.ok(!birthdayLine({ day: 24, year: 2004, turningAge: 23, daysUntil: 361 }, 'Ace').includes('2004'));
});

test('grouped by month in upcoming order; months in a later year carry the year', () => {
    const birthdays = [
        { userId: 'c', month: 3, day: 15, daysUntil: 107 },
        { userId: 'a', month: 12, day: 3, daysUntil: 5 },
        { userId: 'b', month: 12, day: 9, daysUntil: 11 },
        { userId: 'd', month: 11, day: 24, turningAge: 23, daysUntil: 361 },
        { userId: 'e', month: 11, day: 29, daysUntil: 1 },
    ];
    const [page, ...rest] = birthdayListPages({ ...base, birthdays, nameOf: id => id.toUpperCase() });
    assert.equal(rest.length, 0);
    assert.equal(page.title, '🎂 Upcoming birthdays');
    assert.match(page.description, /^\*\*5\*\* birthdays in the next 365 days/);
    assert.deepEqual(page.fields.map(f => f.name), ['November', 'December', 'March 2027', 'November 2027']);
    assert.equal(page.fields[1].value, '`03` **A** · in 5 days\n`09` **B** · in 11 days');
    assert.equal(page.fields[3].value, '`24` **D** · turning 23 · in 361 days');
    assert.match(page.footer.text, /^Member72’s Digital World · birthdays start at midnight Pacific/);
});

test('an empty list says so in one page', () => {
    const pages = birthdayListPages({ ...base, days: 7, birthdays: [], nameOf: () => '' });
    assert.equal(pages.length, 1);
    assert.equal(pages[0].description, 'No birthdays in the next 7 days.');
    assert.deepEqual(pages[0].fields, []);
});

test('a big server is split into pages inside Discord\'s embed limits', () => {
    const birthdays = [];
    for (let i = 0; i < 600; i++) {
        const daysUntil = Math.floor(i * 365 / 600);
        const at = new Date(Date.UTC(2026, 10, 28 + daysUntil));
        birthdays.push({ userId: String(i), month: at.getUTCMonth() + 1, day: at.getUTCDate(), daysUntil });
    }
    const pages = birthdayListPages({ ...base, birthdays, nameOf: id => `A rather long display name ${id}` });
    assert.ok(pages.length > 1);
    let lines = 0;
    for (const [i, p] of pages.entries()) {
        assert.ok(p.fields.length <= 25);
        const size = p.title.length + (p.description?.length ?? 0) + p.footer.text.length
            + p.fields.reduce((n, f) => n + f.name.length + f.value.length, 0);
        assert.ok(size <= 6000, `page ${i + 1} is ${size} characters`);
        for (const f of p.fields) {
            assert.ok(f.value.length <= 1024);
            lines += f.value.split('\n').length;
        }
        assert.equal(p.title, `🎂 Upcoming birthdays (${i + 1}/${pages.length})`);
    }
    assert.equal(lines, 600);
    assert.ok(pages.flatMap(p => p.fields).some(f => f.name.endsWith('(continued)')));
});

test('the zone label is readable', () => {
    assert.match(zoneLabel('America/Los_Angeles'), /Pacific/);
    assert.equal(zoneLabel('UTC-7'), 'UTC-7');
});
