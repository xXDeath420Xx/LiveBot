import './fixtures/test-log-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';

/*
 * GAME-31: fortunes and lucky numbers belong to the member and the day, horoscopes to the sign and the day, the week or the month.
 * The seed used to be "member number + date": the number is too big for JavaScript, the date got lost, and everybody got the same all year.
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
after(() => pool.end().catch(() => {}));
const { default: knowledge } = await import('../commands/info/info.js');
const { handleHoroscope } = await import('../commands/fun/fun-astrology-handler.js');
const { periodKey } = await import('../utils/daily-random.js');

const SIGNS = ['aries', 'taurus', 'gemini', 'cancer', 'leo', 'virgo', 'libra', 'scorpio', 'sagittarius', 'capricorn', 'aquarius', 'pisces'];
const DAY = 86400_000, START = Date.UTC(2026, 11, 28, 12);      // a Monday
const members = Array.from({ length: 40 }, (_, i) => String(1234567890123456700n + BigInt(i)));     // 19 digits, one apart
/** What `run` answers to this member on that day, without the time stamp. */
async function answer(t, run, { user = members[0], day = 0, options = {} } = {}) {
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: START + day * DAY });
    let shown = null;
    await run({ user: { id: user }, guildId: null, options: { getString: (k) => options[k] ?? null }, deferReply: async () => {}, editReply: async (p) => { shown = p.embeds[0].data; } });
    t.mock.timers.reset();
    return JSON.stringify([shown.description, shown.fields]);
}
const lucky = (i) => knowledge.fortuneLucky(i), daily = (i) => knowledge.fortuneDaily(i);
const many = async (list, ask) => { const out = []; for (const x of list) out.push(await ask(x)); return out; };

test('members get their own lucky numbers and fortune, the same all day and others the next', async (t) => {
    for (const run of [lucky, daily]) {
        assert.equal(await answer(t, run), await answer(t, run));
        assert.ok(new Set(await many(members, (user) => answer(t, run, { user }))).size >= 38, 'members one number apart');
        assert.ok(new Set(await many(Array.from({ length: 60 }, (_, d) => d), (day) => answer(t, run, { day }))).size >= 57, 'sixty days');
    }
});

test('six different lucky numbers from 1 to 50', async (t) => {
    for (const user of members) {
        const six = JSON.parse(await answer(t, lucky, { user }))[0].match(/\d+/g).map(Number);
        assert.equal(new Set(six).size, 6);
        assert.ok(six.every((n) => n >= 1 && n <= 50));
    }
});

test('twelve signs, twelve horoscopes, every day', async (t) => {
    const taurus = new Set();
    for (let day = 0; day < 60; day++) {
        const all = await many(SIGNS, (sign) => answer(t, handleHoroscope, { day, options: { sign } }));
        assert.equal(new Set(all).size, 12, `day ${day}`);
        assert.ok(all.every((x) => !x.includes('undefined')));
        taurus.add(all[1]);
    }
    assert.ok(taurus.size > 40);
});

test('/fun astrology: a weekly horoscope lasts from Monday to Sunday, a monthly one the whole month', async (t) => {
    const week = await many([0, 1, 6, 7], (day) => answer(t, handleHoroscope, { day, options: { sign: 'leo', period: 'weekly' } }));
    assert.equal(new Set(week.slice(0, 3)).size, 1);
    assert.notEqual(week[3], week[0]);
    const month = await many([4, 20, 34, 35], (day) => answer(t, handleHoroscope, { day, options: { sign: 'leo', period: 'monthly' } }));   // 1, 17 and 31 January, 1 February
    assert.equal(new Set(month.slice(0, 3)).size, 1);
    assert.notEqual(month[3], month[0]);
    assert.notEqual(await answer(t, handleHoroscope, { day: 0, options: { sign: 'leo' } }), await answer(t, handleHoroscope, { day: 1, options: { sign: 'leo' } }));
    assert.deepEqual([periodKey('weekly', new Date('2027-01-03T23:59:00Z')), periodKey('weekly', new Date('2027-01-04T00:00:00Z')), periodKey('monthly', new Date('2027-01-31T23:59:00Z'))], ['week 2026-12-28', 'week 2027-01-04', '2027-01']);
});
