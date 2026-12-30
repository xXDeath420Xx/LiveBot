import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { twoServers, HERE, OURS, THEIRS, STAFF } from './fixtures/two-servers.js';

/*
 * What the bot does by itself (posts, edits, clean-ups on a timer) with a channel somebody saved: only in the server the row belongs
 * to. In each test the bot is in a second server too, and the row names a channel there. Fakes only: no database, no Discord.
 */
process.env.BOT_ENCRYPTION_KEY ||= 'a'.repeat(64);
const { default: pool } = await import('../utils/db.js');
const real = { execute: pool.execute, query: pool.query };
const sql = [];
test.beforeEach(() => { sql.length = 0; pool.execute = pool.query = async (q, p) => { sql.push([String(q).replace(/\s+/g, ' ').trim(), p]); return /^\s*SELECT/i.test(q) ? [[]] : [{ affectedRows: 1, insertId: 1 }]; }; });
test.after(async () => { Object.assign(pool, real); delete globalThis.botManager; await pool.end().catch(() => {}); });
const wrote = (re) => sql.filter(([q]) => re.test(q));

test('a purge rule deletes and reports in its own server only', async () => {
    const { sweepRule } = await import('../jobs/purge-rule-sweeper.js');
    const rule = { id: 4, guildId: HERE, channelId: OURS, logChannelId: null, name: 'Old posts', enabled: true, dryRun: false, ttlSeconds: 60, target: 'matching', matchMode: 'any', filters: {}, exemptPinned: false, exemptBots: false, exemptRoleIds: [], exemptUserIds: [], scanComplete: true, scanCursor: null };

    const w = twoServers({ author: STAFF }).install();
    assert.equal(await sweepRule({ ...rule, channelId: THEIRS }), null);
    assert.deepEqual([w.ours, w.theirs], [[], []], 'not even read');
    assert.match(String(wrote(/last_error/)[0]?.[1]), /Channel not found/, 'the page says why');

    await sweepRule({ ...rule, logChannelId: THEIRS });
    assert.ok(w.did().some((what) => /delete/.test(what)), 'in its own channel it works as before');
    assert.deepEqual(w.theirs, [], 'and reports nowhere else');

    await sweepRule({ ...rule, logChannelId: OURS });
    assert.ok(w.did().includes('send'));
});

test('a scheduled purge empties a channel of its own server only', async () => {
    const { executePurge } = await import('../jobs/purge-scheduler.js');
    const w = twoServers({ author: STAFF }).install();
    assert.equal(await executePurge(HERE, THEIRS), 0);
    assert.deepEqual(w.theirs, []);
    assert.ok(await executePurge(HERE, OURS) > 0);
    assert.deepEqual(w.theirs, []);
});
