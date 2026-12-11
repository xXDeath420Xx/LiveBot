import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedemptionCounts, countForEvent, ordinal } from '../core/twitch-redemption-counts.js';
import { createRenderer, templateWarnings, STREAM_VARS } from '../core/stream-bot/render.js';
import { createMemoryStore } from '../core/custom-command-store.js';

/*
 * {reward.count} / {reward.count_ordinal} (2026-12-09): how many times the person behind a Twitch channel point redemption
 * has redeemed that reward in the last 365 days, this one included exactly once whether or not the EventSub handler has
 * stored its row yet. DB-free: a fake pool that keeps twitch_redemption_events rows in memory and answers the two query
 * shapes createRedemptionCounts uses (ownership and forViewer).
 */

const DAY = 86_400_000;
const B = '900';

function fakeDb(rows) {
    const calls = [];
    const query = async (sql, params) => {
        calls.push(sql);
        const p = [...params];
        const b = p.shift();
        const inChannel = rows.filter((r) => r.broadcaster_id === b);
        if (/GROUP BY redeemer_user_id, redeemer_user_login/.test(sql)) {   // ownership()
            const seen = new Map();
            for (const r of inChannel) {
                if (!r.redeemer_user_id || !r.redeemer_user_login) continue;
                const k = `${r.redeemer_user_id}|${r.redeemer_user_login}`;
                const cur = seen.get(k);
                if (!cur || r.redeemed_at > cur.at) seen.set(k, { id: r.redeemer_user_id, login: r.redeemer_user_login, display_name: r.redeemer_user_name ?? null, at: r.redeemed_at });
            }
            return [[...seen.values()]];
        }
        // forViewer()
        const days = Number(/INTERVAL (\d+) DAY/.exec(sql)[1]);
        const id = /redeemer_user_id = \?/.test(sql) ? p.shift() : null;
        const inList = /redeemer_user_login IN \(([?,]+)\)/.exec(sql);
        const logins = inList ? p.splice(0, inList[1].split(',').length) : [];
        const rewardId = /AND reward_id = \?/.test(sql) ? p.shift() : null;
        const exclude = /redemption_id <> \?/.test(sql) ? p.shift() : null;
        const since = Date.now() - days * DAY;
        const hit = inChannel.filter((r) => r.reward_id && r.redeemed_at.getTime() > since && r.status !== 'canceled'
            && ((id && r.redeemer_user_id === id) || (!r.redeemer_user_id && logins.includes(r.redeemer_user_login)))
            && (!rewardId || r.reward_id === rewardId)
            && (!exclude || r.redemption_id == null || r.redemption_id !== exclude));
        const by = new Map();
        for (const r of hit) {
            const g = by.get(r.reward_id) || { reward_id: r.reward_id, title: r.reward_title, cnt: 0, last_at: r.redeemed_at };
            g.cnt++;
            if (r.redeemed_at > g.last_at) g.last_at = r.redeemed_at;
            by.set(r.reward_id, g);
        }
        return [[...by.values()].sort((a, c) => c.cnt - a.cnt)];
    };
    return { query, calls };
}

let seq = 0;
const row = ({ user = '100', login = 'firstguy', reward = 'first', daysAgo = 1, status = 'fulfilled', redemption = `r${++seq}` } = {}) => ({
    broadcaster_id: B, reward_id: reward, reward_title: reward === 'first' ? 'First' : 'Other', redeemer_user_id: user, redeemer_user_login: login,
    redeemer_user_name: login, status, redeemed_at: new Date(Date.now() - daysAgo * DAY), redemption_id: redemption,
});
const redemption = ({ id = 'now-1', user = '100', login = 'firstguy', reward = 'first', platform = 'twitch' } = {}) => ({
    type: 'redemption', platform, channelId: B, user: { id: user, login, name: 'FirstGuy' }, amount: 100, currency: 'points',
    metadata: { reward: 'First', rewardId: reward, redemptionId: id, status: 'unfulfilled' },
});

function history() {
    return [
        row(), row(), row({ daysAgo: 200 }),                       // 3 counted
        row({ status: 'canceled' }),                               // refunded: not counted
        row({ reward: 'hydrate' }), row({ reward: 'hydrate' }),    // another reward
        row({ user: '200', login: 'someoneelse' }),                // another viewer
        row({ daysAgo: 400 }),                                     // outside 365 days
    ];
}

test('ordinal', () => {
    const want = { 1: '1st', 2: '2nd', 3: '3rd', 4: '4th', 11: '11th', 12: '12th', 13: '13th', 21: '21st', 22: '22nd', 101: '101st', 111: '111th', 112: '112th', 0: '0th' };
    for (const [n, s] of Object.entries(want)) assert.equal(ordinal(Number(n)), s, n);
    assert.equal(ordinal(-1), '');
    assert.equal(ordinal(1.5), '');
    assert.equal(ordinal('x'), '');
});

test('the current redemption counts once whether or not its row is stored yet', async () => {
    const rows = history();
    const counts = createRedemptionCounts({ db: fakeDb(rows) });
    const ev = redemption({ id: 'now-1' });
    assert.equal(await countForEvent(counts, ev), 4, 'automation ran before the EventSub insert');
    rows.push(row({ daysAgo: 0, redemption: 'now-1' }));
    assert.equal(await countForEvent(counts, ev), 4, 'automation ran after the insert');
    rows.push(row({ daysAgo: 0, redemption: 'now-1' }));
    assert.equal(await countForEvent(counts, ev), 4, 'a duplicate row of the same redemption is not counted twice');
});

test('refunds, other rewards, other viewers and rows older than 365 days are left out', async () => {
    const counts = createRedemptionCounts({ db: fakeDb(history()) });
    assert.equal(await countForEvent(counts, redemption()), 4);
    assert.equal(await countForEvent(counts, redemption({ reward: 'hydrate' })), 3);
    assert.equal(await countForEvent(counts, redemption({ user: '200', login: 'someoneelse' })), 2);
    assert.equal(await countForEvent(counts, redemption({ user: '300', login: 'newviewer' })), 1, 'a first redemption is 1');
});

test('legacy id-less rows of a login this id solely carried are counted (the !redeems rule)', async () => {
    const rows = [row(), { ...row(), redeemer_user_id: null }];
    const counts = createRedemptionCounts({ db: fakeDb(rows) });
    assert.equal(await countForEvent(counts, redemption()), 3);
});

test('not applicable: other events, other platforms, no redeemer id, no redemption id', async () => {
    const db = fakeDb(history());
    const counts = createRedemptionCounts({ db });
    assert.equal(await countForEvent(counts, { ...redemption(), type: 'cheer' }), null);
    assert.equal(await countForEvent(counts, redemption({ platform: 'kick' })), null);
    assert.equal(await countForEvent(counts, { ...redemption(), user: { login: 'firstguy', name: 'FirstGuy' } }), null);
    assert.equal(await countForEvent(counts, redemption({ id: null })), null);
    assert.equal(await countForEvent(null, redemption()), null);
    assert.equal(db.calls.length, 0, 'no query for any of them');
});

test('render: {reward.count} and {reward.count_ordinal}', async () => {
    const rows = history();
    const counts = createRedemptionCounts({ db: fakeDb(rows) });
    let calls = 0;
    const render = createRenderer({ variableStore: createMemoryStore(), rewardCount: (ev) => { calls++; return countForEvent(counts, ev); } });
    const t = '{user.name} got first! They have been first {reward.count} times ({reward.count_ordinal}).';
    assert.equal(await render(t, { ev: redemption(), profileId: 7 }), 'FirstGuy got first! They have been first 4 times (4th).');
    assert.equal(calls, 1, 'one lookup for both tokens');
    rows.push(row({ daysAgo: 0, redemption: 'now-1' }));
    assert.equal(await render('{reward.count_ordinal}', { ev: redemption(), profileId: 7 }), '4th');
    assert.equal(await render('{user.name}: {reward.count}|{reward.count_ordinal}', { ev: { type: 'follow', platform: 'twitch', channelId: B, user: { id: '100', login: 'firstguy', name: 'FirstGuy' } }, profileId: 7 }), 'FirstGuy: |');
});

test('render: not read when the text does not use it; a failed lookup is empty', async () => {
    let calls = 0;
    const render = createRenderer({ variableStore: createMemoryStore(), rewardCount: () => { calls++; return 5; } });
    assert.equal(await render('{user.name} redeemed {reward}', { ev: redemption(), profileId: 7 }), 'FirstGuy redeemed First');
    assert.equal(calls, 0);
    const errors = [];
    const broken = createRenderer({ variableStore: createMemoryStore(), onError: (e) => errors.push(e), rewardCount: async () => { throw new Error('db down'); } });
    assert.equal(await broken('#{reward.count}#', { ev: redemption(), profileId: 7 }), '##');
    assert.equal(errors.length, 1);
    const none = createRenderer({ variableStore: createMemoryStore() });
    assert.equal(await none('#{reward.count}{reward.count_ordinal}#', { ev: redemption(), profileId: 7 }), '##');
});

test('listed in the editor and known to the save-time check', () => {
    for (const tok of ['{reward.count}', '{reward.count_ordinal}']) {
        const v = STREAM_VARS.find((x) => x.token === tok);
        assert.ok(v && /channel point/i.test(v.description) && /Twitch/.test(v.description), tok);
    }
    assert.deepEqual(templateWarnings('{user.name} got first! They have been first {reward.count} times, the {reward.count_ordinal}.'), []);
});
