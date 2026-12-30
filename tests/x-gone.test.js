import './fixtures/test-log-dir.js';
import './fixtures/test-key.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { _reset, dropSource, reportFail, reportOk } from '../core/feeds/feed-health.js';
import { ASK_GONE_EVERY_MS, goneSince, othersReadable, tellServers } from '../core/feeds/x-gone.js';
import { createXPoller } from '../core/feeds/x-poller.js';
import { pollTwitterAccount } from '../core/twitter-feed.js';
import { isLogAction } from '../core/log-actions.js';
import { up } from '../migrations/791_live_rest.js';
import pool from '../utils/db.js';

/* An X account that is gone for a day: its servers are told once, and it is asked rarely. No X, no Discord, no database. */
const HOUR = 3600_000;
const G = '100000000000000001', G2 = '100000000000000002';
const client = { guilds: { cache: new Map([G, G2].map((g) => [g, { id: g }])) } };
let rows, said;
const row = (id, guild, more = {}) => ({ id, guild_id: guild, channel_id: '5', twitter_username: 'ivy', last_tweet_id: null, failing_since: null, gone_told_at: null, ...more });
const real = { execute: pool.execute };
test.after(() => { pool.execute = real.execute; });
test.beforeEach((t) => {
    _reset();
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-02-01T12:00:00Z') });
    rows = [row(1, G), row(2, G2)];
    said = [];
    pool.execute = async (sql, p) => {
        if (/SET failing_since = \?/.test(sql)) { const hit = rows.filter((r) => p.slice(1).includes(r.id)); hit.forEach((r) => { r.failing_since = p[0]; }); return [{ affectedRows: hit.length }]; }
        if (/SET gone_told_at = \?/.test(sql)) {
            const r = rows.find((x) => x.id === p[1]);
            if (r.gone_told_at && r.gone_told_at > p[2]) return [{ affectedRows: 0 }];
            r.gone_told_at = p[0]; said.push(r.guild_id);
            return [{ affectedRows: 1 }];
        }
        return [[]];
    };
});
const other = (readable) => (readable ? reportOk('twitter:fern', { platform: 'twitter', label: 'X @fern' }) : reportFail('twitter:fern', '404', { platform: 'twitter', label: 'X @fern' }));
/** One check of @ivy as the poller makes it, with the rows as the database has them now. */
const check = (readable) => pollTwitterAccount('ivy', rows.map((r) => ({ ...r })), { read: async () => (readable ? { ok: true, tweets: [] } : { ok: false, tweets: [], soft: true, error: 'FxTwitter 404' }), clientFor: () => client }).catch(() => {});
/** Hours in which both are asked every half hour. */
async function hours(t, n, { ivy, fern }) { for (let i = 0; i < n * 2; i++) { t.mock.timers.tick(HOUR / 2); other(fern); await check(ivy); } }

test('a whole day of failing while others can be read: each server is told once, until it can be read again', async (t) => {
    await hours(t, 2, { ivy: true, fern: true });
    await hours(t, 24, { ivy: false, fern: true });
    assert.deepEqual([said, goneSince(rows)], [[], null], 'not a whole day yet');
    await hours(t, 1, { ivy: false, fern: true });
    assert.deepEqual(said, [G, G2]);
    await hours(t, 5, { ivy: false, fern: true });
    _reset();                                      // a restart: what is in memory is gone, the rows are not
    await check(false);
    await hours(t, 30, { ivy: false, fern: true });
    assert.deepEqual(said, [G, G2], 'once, also after a restart');
    await hours(t, 1, { ivy: true, fern: true });
    assert.deepEqual([rows[0].failing_since, goneSince(rows)], [null, null], 'one good check ends it');
    await hours(t, 25, { ivy: false, fern: true });
    assert.deepEqual(said, [G, G2, G, G2], 'a second time is said again');
});

test('a day in which nobody could be read does not count, whoever comes back first', async (t) => {
    await hours(t, 1, { ivy: true, fern: true });
    await hours(t, 30, { ivy: false, fern: false });
    other(true);
    await check(false);                            // the reader is back, and this is one of its random 404s
    assert.deepEqual([said, goneSince(rows)], [[], null]);
    await hours(t, 23, { ivy: false, fern: true });
    assert.deepEqual(said, [], 'the day begins when the others could be read again');
    await hours(t, 2, { ivy: false, fern: true });
    assert.deepEqual(said, [G, G2]);
});

test('an account whose feed was removed does not hide that nobody can be read', async (t) => {
    reportOk('twitter:moss', { platform: 'twitter', label: 'X @moss' });      // its feed is removed right after: never asked again
    await hours(t, 1, { ivy: true, fern: true });
    await hours(t, 30, { ivy: false, fern: false });
    assert.equal(othersReadable('ivy'), false);
    other(true);
    await check(false);
    assert.deepEqual([said, goneSince(rows)], [[], null]);
    // one that is gone is asked every four hours, and that still counts
    _reset(); other(true);
    for (let i = 0; i < 3; i++) reportFail('twitter:gone', '404', { platform: 'twitter', label: 'X @gone' });
    dropSource('twitter:fern');
    t.mock.timers.tick(4.6 * HOUR);
    assert.equal(othersReadable('ivy'), false);
});

test('restarts during the day do not begin it again, and one failed check after a pause is no day', async (t) => {
    await hours(t, 12, { ivy: false, fern: true });
    const since = rows[0].failing_since;
    _reset();
    assert.equal(othersReadable('ivy'), null, 'after a start nobody knows');
    await check(false);
    assert.equal(rows[0].failing_since, since);
    await hours(t, 13, { ivy: false, fern: true });
    assert.deepEqual(said, [G, G2]);

    // removed for two days and added again: a new row, though the account may still be in memory
    said.length = 0;
    rows = [row(9, G)];
    t.mock.timers.tick(48 * HOUR); other(true);
    await check(false);
    assert.deepEqual([said, goneSince(rows)], [[], null]);
    dropSource('twitter:fern');
    assert.equal(othersReadable('ivy'), null, 'the only account of all: not known either');
});

test('a server that added the feed later is told after a day of its own; two checks at once say it once; without the columns nothing happens', async (t) => {
    await hours(t, 25, { ivy: false, fern: true });
    rows.push(row(3, G, { failing_since: new Date(Date.now() - HOUR) }));
    said.length = 0;
    await check(false);
    assert.deepEqual(said, []);
    rows.forEach((r) => { r.gone_told_at = null; });
    const both = rows.slice(0, 2).map((r) => [{ ...r }, client]);
    const logged = [];
    await Promise.all([1, 2].map(() => tellServers('ivy', both, { log: async (g, entry) => { logged.push([g.id, entry.description]); } })));
    assert.deepEqual(logged.map(([g]) => g), [G, G2]);
    assert.match(logged[0][1], /@ivy .* renamed, private, suspended or deleted/);
    said.length = 0;
    rows = [{ id: 1, guild_id: G, channel_id: '5', twitter_username: 'ivy', last_tweet_id: null }];
    await hours(t, 30, { ivy: false, fern: true });
    assert.deepEqual([said, 'failing_since' in rows[0]], [[], false]);
});

test('the poller asks a gone account every four hours, and as before once it can be read', async (t) => {
    const poller = createXPoller({ db: { execute: async (sql) => (/FROM twitter_feeds/.test(sql) ? [rows] : [[]]) }, poll: async () => { throw new Error('404'); }, log: { debug() {}, warn() {} } });
    const next = async () => { await poller.refresh(true); const st = poller.state.get('x:ivy'); st.nextAt = 0; await poller.tick(); return st.nextAt - Date.now(); };
    assert.ok(await next() < 10 * 60_000, 'a failing account is asked again within minutes');
    rows[0].failing_since = new Date(Date.now() - 25 * HOUR);
    const wait = await next();
    assert.ok(wait > ASK_GONE_EVERY_MS * 0.8 && wait < 5 * HOUR, `${wait}`);
    rows[0].failing_since = null;
    assert.ok(await next() < 10 * 60_000);
});

test('the log action has a name, and the migration keeps what servers have', async () => {
    assert.ok(isLogAction('system.feedGone'));
    const run = async (has) => { const did = []; await up({ query: async (sql) => { did.push(sql); return [/information_schema/.test(sql) && has ? [{ 1: 1 }] : []]; } }); return did.filter((q) => /check_owner/.test(q) && !/information_schema/.test(q)); };
    const first = await run(false), again = await run(true);
    assert.match(first[0], /ADD COLUMN IF NOT EXISTS check_owner .* DEFAULT 0$/);
    assert.match(first[1], /SET DEFAULT 1$/);
    assert.deepEqual(again, [first[1]], 'a second run does not touch a choice');
});
