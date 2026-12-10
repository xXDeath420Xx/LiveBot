/* Pure rules of core/twitch-redemption-counts.js (no database). The counting queries are in redemption-counts-db.test.js. */
import test from 'node:test';
import assert from 'node:assert/strict';

const mod = () => import('../core/twitch-redemption-counts.js');
const R = [{ reward_id: 'a', title: 'Hydrate' }, { reward_id: 'b', title: 'Song Request' }, { reward_id: 'c', title: 'Song Skip' }];

test('matchReward', async () => {
    const { matchReward } = await mod();
    assert.equal(matchReward(R, 'HYDRATE!').reward.reward_id, 'a');
    assert.deepEqual(matchReward(R, 'song').ambiguous.map((r) => r.reward_id), ['b', 'c']);
    assert.equal(matchReward(R, 'song req').reward.reward_id, 'b');
    assert.equal(matchReward(R, 'skip song').reward.reward_id, 'c');
    assert.ok(matchReward(R, 'pizza').none);
    assert.ok(matchReward(R, '   ').none);
    assert.equal(matchReward([{ reward_id: 'x', title: 'Song' }, ...R], 'song').reward.reward_id, 'x');
});

test('normalizeTitle strips accents, punctuation and case', async () => {
    const { normalizeTitle } = await mod();
    assert.equal(normalizeTitle('  Café -- Time!!  '), 'cafe time');
    assert.equal(normalizeTitle(null), '');
});

test('mergeLegacyGroups folds login:x into the id group that carried x', async () => {
    const { mergeLegacyGroups } = await mod();
    const out = mergeLegacyGroups([
        { key: '111', user_id: '111', login: 'newname', display_name: 'NewName', logins: ['oldname', 'newname'], count: 3, last_at: '2026-12-01T00:00:00Z' },
        { key: 'login:oldname', user_id: null, login: 'oldname', display_name: null, logins: ['oldname'], count: 2, last_at: '2026-12-05T00:00:00Z' },
        { key: 'login:stranger', user_id: null, login: 'stranger', display_name: null, logins: ['stranger'], count: 1, last_at: '2026-12-02T00:00:00Z' },
    ]);
    assert.equal(out.length, 2);
    const merged = out.find((g) => g.user_id === '111');
    assert.equal(merged.count, 5);
    assert.equal(merged.login, 'newname');
    assert.equal(merged.last_at, '2026-12-05T00:00:00Z');
    assert.equal(out.find((g) => g.key === 'login:stranger').count, 1);
});

test('mergeLegacyGroups never guesses when two ids carried the login', async () => {
    const { mergeLegacyGroups } = await mod();
    const out = mergeLegacyGroups([
        { key: '1', user_id: '1', login: 'dup', logins: ['dup'], count: 1, last_at: 'x' },
        { key: '2', user_id: '2', login: 'dup', logins: ['dup'], count: 1, last_at: 'x' },
        { key: 'login:dup', user_id: null, login: 'dup', logins: ['dup'], count: 4, last_at: 'x' },
    ]);
    assert.equal(out.length, 3);
    assert.deepEqual(out.map((g) => g.count), [1, 1, 4]);
});

test('periodDays only allows 30/90/365', async () => {
    const { periodDays, PERIOD_DAYS, DEFAULT_DAYS } = await mod();
    assert.equal(periodDays('7'), 365);
    assert.equal(periodDays('90'), 90);
    assert.equal(periodDays(30), 30);
    assert.equal(periodDays(undefined), 365);
    assert.equal(periodDays('1; DROP TABLE x', 90), 90);
    assert.deepEqual([...PERIOD_DAYS], [30, 90, 365]);
    assert.equal(DEFAULT_DAYS, 365);
    assert.ok(Object.isFrozen(PERIOD_DAYS));
});

test('createRedemptionCounts rejects a table name that is not plain', async () => {
    const { createRedemptionCounts } = await mod();
    assert.throws(() => createRedemptionCounts({ db: {}, table: 'x`; DROP TABLE y' }), /bad table name/);
});

test('mergeLegacyGroups with an ownership map: owner without a group gets one; unowned logins stay separate', async () => {
    const { mergeLegacyGroups } = await mod();
    const owners = new Map([['oldname', { id: '111', login: 'newname', display_name: 'NewName' }]]);
    const out = mergeLegacyGroups([
        { key: 'login:oldname', user_id: null, login: 'oldname', logins: ['oldname'], count: 2, last_at: '2026-12-01T00:00:00Z' },
        { key: 'login:alice', user_id: null, login: 'alice', logins: ['alice'], count: 3, last_at: '2026-12-01T00:00:00Z' },
    ], owners);
    assert.equal(out.length, 2);
    const o = out.find((g) => g.user_id === '111');
    assert.deepEqual([o.count, o.login, o.display_name], [2, 'newname', 'NewName']);
    assert.equal(out.find((g) => g.key === 'login:alice').count, 3);
});

test('normalizeTitle: emoji-only titles are empty and combining marks are stripped', async () => {
    const { normalizeTitle, matchReward } = await mod();
    assert.equal(normalizeTitle('\u{1F355}'), '');
    assert.equal(normalizeTitle('Cre\u0300me'), 'creme');
    assert.ok(matchReward([{ reward_id: 'p', title: '\u{1F355}' }], '\u{1F355}').none);
});

test('normalizeTitle strips combining marks outside the Latin range and never splits a word at one', async () => {
    const { normalizeTitle } = await mod();
    assert.equal(normalizeTitle('\u0939\u093f\u0928\u094d\u0926\u0940'), '\u0939\u0928\u0926');   // Devanagari vowel signs and virama: one word, no spaces
    assert.equal(normalizeTitle('\u05e9\u05b8\u05c1\u05dc\u05d5\u05b9\u05dd'), '\u05e9\u05dc\u05d5\u05dd');   // Hebrew niqqud
    assert.equal(normalizeTitle('\u30ac'), '\u30ab');   // Japanese dakuten (U+3099 after NFKD)
    assert.equal(normalizeTitle('\u0645\u064e\u0631\u0652\u062d\u064e\u0628\u064b\u0627'), '\u0645\u0631\u062d\u0628\u0627');   // Arabic harakat
});
