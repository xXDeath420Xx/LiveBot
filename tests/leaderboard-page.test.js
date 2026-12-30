/* The public leaderboard (dashboard/services/leaderboard-page.js): it uses the member list the dashboard already has, and ranks the people who are here. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { leaderboardPage, listComplete } from '../dashboard/services/leaderboard-page.js';

const rows = (n) => Array.from({ length: n }, (_, i) => ({ user_id: String(i + 1), level: 100 - i, xp: 5 }));
const guildWith = (ids, { memberCount = ids.length, fetch } = {}) => {
    const calls = [];
    return { calls, memberCount, members: { cache: new Map(ids.map((id) => [id, { id }])), fetch: (o) => { calls.push(o); return fetch ? fetch(o) : Promise.resolve(new Map()); } } };
};

test('a complete list: Discord is not asked, people who left are not counted, and ranks run on across pages', async () => {
    const here = Array.from({ length: 60 }, (_, i) => String(i + 1)).filter((id) => !['2', '3', '30'].includes(id));
    const guild = guildWith(here);
    assert.equal(listComplete(guild), true);
    const one = await leaderboardPage(guild, rows(60));
    assert.deepEqual(one.entries.slice(0, 3).map((e) => [e.rank, e.member.id]), [[1, '1'], [2, '4'], [3, '5']]);
    assert.deepEqual([one.total, one.totalPages, one.entries.length, one.entries.at(-1).rank], [57, 3, 25, 25]);
    const two = await leaderboardPage(guild, rows(60), { page: 2 });
    assert.deepEqual([two.entries[0].rank, two.entries.at(-1).rank], [26, 50]);
    assert.equal(guild.calls.length, 0);
});

test('a page past the end shows the last one, and an empty board is one empty page', async () => {
    const guild = guildWith(['1', '2']);
    assert.deepEqual(await leaderboardPage(guild, rows(2), { page: 99 }).then((b) => [b.page, b.entries.length]), [1, 2]);
    assert.deepEqual(await leaderboardPage(guild, []).then((b) => [b.page, b.totalPages, b.total, b.entries.length]), [1, 1, 0, 0]);
});

test('an incomplete list asks only for the people missing from it, and never waits for long', async () => {
    const part = guildWith(['1', '2'], { memberCount: 500, fetch: ({ user }) => Promise.resolve(new Map(user.filter((id) => id !== '4').map((id) => [id, { id }]))) });
    const b = await leaderboardPage(part, rows(5));
    assert.deepEqual(part.calls, [{ user: ['3', '4', '5'] }]);
    assert.deepEqual(b.entries.map((e) => e.rank), [1, 2, 3, 5], 'nobody else moves up when one cannot be named');
    const slow = guildWith(['1'], { memberCount: 500, fetch: () => new Promise(() => {}) });
    const t = Date.now();
    assert.deepEqual((await leaderboardPage(slow, rows(3), { waitMs: 60 })).entries.map((e) => e.member.id), ['1']);
    assert.ok(Date.now() - t < 1000);
    const failing = guildWith([], { memberCount: 9, fetch: () => Promise.reject(new Error('no')) });
    assert.deepEqual((await leaderboardPage(failing, rows(2))).entries, []);
});
