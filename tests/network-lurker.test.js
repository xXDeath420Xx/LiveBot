import './fixtures/test-log-dir.js';
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pool from '../utils/db.js';
import { fakePost } from './fixtures/fake-post.js';

/*
 * The lurker check looks for accounts that joined many of our servers and are active in few. It never could: the number
 * of servers somebody was active in stopped at 1, and rejoining one server counted as another (audit of 29 December
 * 2026, MOD-38). Both are counted from the join history and the last-activity records now. The stub below keeps the two
 * tables and answers a query by the conditions it really has, so leaving one out fails here.
 */
const HERE = '100000000000000971';
const WHO = '200000000000000971';
const server = (n) => `1000000000000009${80 + n}`;
let joins = [];        // { guild, daysAgo, source }
let activity = [];     // { guild, message, voice }
let counters = null;   // the network_member_activity row
const recorded = [];
async function answer(q, params = []) {
    const flat = String(q).replace(/\s+/g, ' ').trim();
    if (/FROM network_member_activity WHERE user_id/.test(flat)) return [counters ? [counters] : []];
    if (/FROM member_join_history/.test(flat)) {
        const rows = joins.filter((j) => (!/source = 'live'/.test(flat) || j.source === 'live') && (!/INTERVAL 365 DAY/.test(flat) || j.daysAgo <= 365));
        const n = /COUNT\(DISTINCT guild_id\)/.test(flat) ? new Set(rows.map((j) => j.guild)).size : rows.length;
        return [n ? [{ user_id: WHO, n }] : []];
    }
    if (/FROM member_activity/.test(flat)) {
        const rows = activity.filter((a) => a.message || (/last_voice_at IS NOT NULL/.test(flat) && a.voice));
        return [rows.length ? [{ user_id: WHO, n: rows.length }] : []];
    }
    if (/^INSERT INTO join_gate_events/.test(flat)) { recorded.push(params[3]); return [{ affectedRows: 1 }]; }
    if (/^SELECT/i.test(flat)) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
}
const real = { execute: pool.execute, query: pool.query };
pool.execute = answer;
pool.query = answer;
after(async () => { Object.assign(pool, real); await pool.end().catch(() => {}); });

const { serversOf, getNetworkActivity } = await import('../core/network-intel.js');
const { checkNetworkOnJoin } = await import('../core/network-gate.js');
const { up } = await import('../migrations/577_member_records_by_user.js');
const CFG = { network_lurker_enabled: 1, network_lurker_action: 'flag', network_lurker_min_guilds: 5, network_lurker_max_active_pct: 10, network_lurker_min_account_days: 30 };

beforeEach(() => {
    joins = []; activity = []; recorded.length = 0;
    // What the rough counters said, whatever the person really did.
    counters = { user_id: WHO, guilds_joined: 12, guilds_active: 1, guilds_banned_from: 0, account_created_at: new Date('2020-01-01') };
});
const join = (n, daysAgo = 10, source = 'live') => joins.push({ guild: server(n), daysAgo, source });
const flagged = async () => { recorded.length = 0; await checkNetworkOnJoin(fakePost(HERE, { userId: WHO }).member, CFG); return recorded.includes('network_lurker_flagged'); };

test('different servers are counted, not joins; every server somebody is active in counts', async () => {
    for (let i = 0; i < 4; i++) join(1, i);
    join(2);
    join(3, 400);
    join(4, 5, 'system_message');
    activity = [{ guild: server(1), message: true }, { guild: server(2), voice: true }, { guild: server(3) }];
    assert.deepEqual((await serversOf([WHO])).get(WHO), { joined: 2, active: 2 }, 'not the rejoins, not a join of long ago, not one the bot did not see');
    const row = await getNetworkActivity(WHO);
    assert.deepEqual([row.guilds_joined, row.guilds_active, row.guilds_banned_from], [2, 2, 0]);
});

test('joined many servers and silent in all of them: flagged', async () => {
    for (let i = 1; i <= 5; i++) join(i);
    assert.equal(await flagged(), true);
});

test('rejoining one server, or being active in some, is not lurking', async () => {
    for (let i = 0; i < 9; i++) join(1, i);
    assert.equal(await flagged(), false, 'one server, nine joins: the old counter called every join a server');
    joins = [];
    for (let i = 1; i <= 6; i++) join(i);
    activity = [1, 2, 3].map((n) => ({ guild: server(n), message: true }));
    assert.equal(await flagged(), false, 'active in half of them: the old counter said one');
});

test('nobody is judged when the records cannot be read', async () => {
    for (let i = 1; i <= 6; i++) join(i);
    pool.query = async (q, p) => { if (/member_activity\s+WHERE user_id IN/.test(String(q).replace(/\s+/g, ' '))) throw new Error('db down'); return answer(q, p); };
    try { assert.equal(await flagged(), false); } finally { pool.query = answer; }
});

test('the migration adds each key once', async () => {
    const have = new Set();
    const ran = [];
    const db = { query: async (q, p) => {
        if (/information_schema/.test(q)) return [have.has(p[0]) ? [{ 1: 1 }] : []];
        ran.push(q); have.add(q.match(/ALTER TABLE (\w+)/)[1]);
        return [{}];
    } };
    await up(db);
    await up(db);
    assert.deepEqual(ran, ['ALTER TABLE member_join_history ADD KEY idx_user (user_id)', 'ALTER TABLE member_activity ADD KEY idx_user (user_id)']);
});
