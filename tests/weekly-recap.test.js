/* The weekly recap's numbers (core/weekly-recap-manager.js): seven whole days, next to the seven before them. Database answers are canned. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
process.env.WEEKLY_RECAP_OLLAMA = ',';                                  // no language model in a test
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
const db = (await import('../utils/db.js')).default;
const { buildRecap, change } = await import('../core/weekly-recap-manager.js');
const { securityTxt } = await import('../dashboard/content/security-txt.js');

const from = new Date('2026-12-21T17:00:00Z'); const to = new Date('2026-12-28T17:00:00Z');
function answers(o = {}) {
    const asked = [];
    db.execute = async (sql, params) => {
        asked.push([sql.replace(/\s+/g, ' ').trim(), params]);
        if (/FROM member_join_history/.test(sql)) return [[{ cnt: o.joined ?? 0, week_before: o.joinedBefore ?? 0 }]];
        if (/COUNT\(DISTINCT user_id\) AS active_members/.test(sql)) return [[{ messages: o.messages ?? 0, active_members: o.active ?? 0 }]];
        if (/SUM\(message_count\) AS week_before/.test(sql)) return [[{ week_before: o.messagesBefore ?? null }]];
        if (/GROUP BY channel_id/.test(sql)) return [[{ channel_id: '1', c: 5 }]];
        if (/GROUP BY user_id/.test(sql)) return [[{ user_id: '2', c: 5 }]];
        if (/FROM infractions/.test(sql)) return [[{ total: 0, bans: 0, kicks: 0, timeouts: 0, warns: 0, automatic: 0 }]];
        return [[{ unique_streamers: 0, sessions: 0 }]];
    };
    return asked;
}
const field = (e, name) => e.data.fields.find((f) => f.name === name).value;

test('a share where there is enough to compare, the number where there is not, nothing without a week before', () => {
    assert.equal(change(112, 100), ' (12% more than the week before)');
    assert.equal(change(50, 100), ' (50% less than the week before)');
    assert.equal(change(100, 100), ' (as many as the week before)');
    assert.equal(change(3, 1), ' (1 the week before)', '200% more would say little');
    assert.equal(change(3, 0), '');
});

test('seven whole days up to the day it is posted, compared with the seven before', async () => {
    const asked = answers({ messages: 1120, active: 40, messagesBefore: 1000, joined: 6, joinedBefore: 4 });
    const e = await buildRecap('9', from, to);
    assert.equal(field(e, 'Messages'), '1,120 total · 160/day (12% more than the week before)');
    assert.equal(field(e, 'New members'), '6 (4 the week before)');
    const days = asked.filter(([s]) => /message_stats/.test(s)).map(([, p]) => p.slice(1));
    assert.deepEqual(days, [['2026-12-21', '2026-12-28'], ['2026-12-14', '2026-12-21'], ['2026-12-21', '2026-12-28'], ['2026-12-21', '2026-12-28']]);
    for (const [s] of asked.filter(([x]) => /message_stats/.test(x))) assert.match(s, /stat_date >= \? AND stat_date < \?/);
});

test('a first week says nothing about a week before; a silent week is not posted', async () => {
    answers({ messages: 70, active: 3, joined: 2 });
    const e = await buildRecap('9', from, to);
    assert.equal(field(e, 'Messages'), '70 total · 10/day'); assert.equal(field(e, 'New members'), '2');
    answers({ messagesBefore: 500 });
    assert.equal(await buildRecap('9', from, to), null);
});

test('security.txt: the published address, and an end date that is always ahead and less than a year away', () => {
    for (const day of ['2026-12-29T10:00:00Z', '2027-08-31T23:59:59Z', '2028-02-29T00:00:00Z']) {
        const now = new Date(day); const text = securityTxt(now);
        assert.match(text, /^Contact: mailto:support@certifriedmultitool\.com$/m);
        const ahead = (Date.parse(/^Expires: (.+)$/m.exec(text)[1]) - now) / 86_400_000;
        assert.ok(ahead > 140 && ahead < 365, `${day}: ${ahead}`);
    }
});
