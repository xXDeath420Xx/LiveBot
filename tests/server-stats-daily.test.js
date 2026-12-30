// The daily member count (jobs/server-stats-scheduler.js, core/server-stats-manager.js) covers the servers of every bot, and days that
// were not counted are filled in from the recorded joins and leaves.
import './fixtures/test-log-dir.js';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const { default: ServerStatsManager } = await import('../core/server-stats-manager.js');
const { serversToCount } = await import('../jobs/server-stats-scheduler.js');

const G = '100000000000000001';
let gap = null, changes = [], written = [];
const run = async (sql, params = []) => {
    if (/AS days/.test(sql)) return [[{ days: gap }]];
    if (/AS net/.test(sql)) { assert.deepEqual(params, [G, gap]); return [changes]; }
    if (/INSERT IGNORE INTO server_stats_snapshots/.test(sql)) { for (let i = 0; i < params.length; i += 5) written.push(params.slice(i, i + 5)); return [{}]; }
    return /^\s*select/i.test(sql) ? [[]] : [{ affectedRows: 1 }];
};
const real = { execute: pool.execute, query: pool.query };
beforeEach(() => { gap = null; changes = []; written = []; pool.execute = run; pool.query = run; });
after(async () => { pool.execute = real.execute; pool.query = real.query; await pool.end().catch(() => {}); });

test('servers of every bot are counted, each once, through the bot that serves it', () => {
    const client = (name, ids) => ({ guilds: { cache: new Map(ids.map((id) => [id, { id, seenBy: name }])) } });
    const main = client('main', ['1', '2']), own = client('own', ['2', '3']);
    const bm = { allClientEntries: () => [['default', main], ['own', own]], getClientForGuild: (id) => (id === '1' ? main : own) };
    assert.deepEqual(serversToCount(bm).map((g) => `${g.id} ${g.seenBy}`), ['1 main', '2 own', '3 own']);
});

test('missing days are worked back from today, newest first', async () => {
    const m = new ServerStatsManager({});
    gap = 4;
    changes = [{ ago: 1, net: 5 }, { ago: 3, net: -2 }];   // yesterday 5 more joined than left, three days ago 2 more left
    assert.equal(await m.fillMissingDays(G, { members: 100, bots: 4 }), 4);
    assert.deepEqual(written, [[G, 1, 95, 4, 91], [G, 2, 95, 4, 91], [G, 3, 97, 4, 93], [G, 4, 97, 4, 93]]);
    written = []; gap = 250;
    changes = [{ ago: 2, net: 500 }];   // more joins than there are members: a server that shrank while the bot was away
    await m.fillMissingDays(G, { members: 100, bots: 4 });
    assert.equal(written.length, 250);
    assert.deepEqual([written[0][2], written[1][2], written[249][2]], [100, 4, 4], 'never fewer than its bots');
});

test('nothing is written when yesterday was counted, or when nothing was ever recorded', async () => {
    const m = new ServerStatsManager({});
    for (gap of [0, null]) assert.equal(await m.fillMissingDays(G, { members: 100, bots: 4 }), 0);
    assert.deepEqual(written, []);
});
