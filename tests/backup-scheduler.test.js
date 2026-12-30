import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Collection } from 'discord.js';
import { dueBackup, runDueBackups, weekStart } from '../jobs/backup-scheduler.js';

/*
 * The weekly backup of 29 November 2026 stopped after 19 servers (a deploy restarted the bot during it) and the one of
 * 13 December never started (the process was busy in the second it was due), and nothing made up for either. Now a
 * server is due as long as the running week has no automatic backup of it. COM-35: a new server does not wait for Sunday.
 */

const at = (s) => Date.parse(s);
const SUNDAY = at('2026-12-13T04:00:00Z');

test('a week starts on Sunday 04:00 UTC', () => {
    assert.equal(weekStart(SUNDAY), SUNDAY);
    assert.equal(weekStart(SUNDAY - 1), at('2026-12-06T04:00:00Z'));
    assert.equal(weekStart(at('2026-12-19T23:59:00Z')), SUNDAY);
    assert.equal(weekStart(at('2027-01-01T12:00:00Z')), at('2026-12-27T04:00:00Z'));
});

test('which backup is due', () => {
    const joinedAt = at('2026-10-01T00:00:00Z');
    const lastWeek = at('2026-12-06T04:01:00Z');
    assert.equal(dueBackup({ now: SUNDAY - 1, joinedAt, lastAt: lastWeek }), null);
    assert.equal(dueBackup({ now: SUNDAY, joinedAt, lastAt: lastWeek }), 'weekly');
    assert.equal(dueBackup({ now: at('2026-12-15T10:00:00Z'), joinedAt, lastAt: lastWeek }), 'weekly', 'a missed Sunday is made up for');
    assert.equal(dueBackup({ now: at('2026-12-15T10:00:00Z'), joinedAt, lastAt: SUNDAY + 5000 }), null);
    // the first one
    const joined = at('2026-12-15T10:00:00Z');
    assert.equal(dueBackup({ now: joined + 60_000, joinedAt: joined }), null, 'roles and channels are still arriving');
    assert.equal(dueBackup({ now: joined + 4 * 60_000, joinedAt: joined }), 'first');
    assert.equal(dueBackup({ now: joined + 4 * 60_000, joinedAt: joined, lastAt: lastWeek }), 'first', 'the bot was here before and came back');
    assert.equal(dueBackup({ now: joined + 9 * 60_000, joinedAt: joined, lastAt: joined + 5 * 60_000 }), null, 'and the week is served with it');
});

const guild = (id, joined = '2026-01-01T00:00:00Z') => ({ id, name: `Server ${id}`, joinedTimestamp: at(joined) });
function bots(...lists) {
    const clients = new Map(lists.map((guilds, i) => [`bot${i}`, { isReady: () => true, guilds: { cache: new Collection(guilds.map(g => [g.id, g])) } }]));
    return { clients, serving: new Map(), isStarting: () => false, getClientForGuild(id) { return this.serving.get(id) || [...clients.values()].find(c => c.guilds.cache.has(id)); } };
}
/** server_backups in memory: automatic ones as [guildId, ms], and what was deleted. */
function backupsDb(saved = []) {
    const db = { saved, deleted: [], async execute(sql, params) {
        if (/GROUP BY guild_id/.test(sql)) return [[...new Set(saved.map(s => s[0]))].map(g => ({ guild_id: g, last_s: Math.max(...saved.filter(s => s[0] === g).map(s => s[1])) / 1000 }))];
        if (/^SELECT id/.test(sql)) return [saved.filter(s => s[0] === params[0] && s[2]?.startsWith('Auto Weekly')).sort((a, b) => b[1] - a[1]).map(s => ({ id: s[1] }))];
        if (/^DELETE/.test(sql)) { db.deleted.push(...params); return [{}]; }
        throw new Error(sql);
    } };
    return db;
}
const run = (botManager, db, now, extra = {}) => runDueBackups({
    botManager, db, now, paceMs: 0, snapshotOf: async (g) => ({ meta: {}, discord: { members: [] }, of: g }),
    save: async (id, name, snap) => { db.saved.push([id, now, name, snap.of]); }, ...extra,
});

test('a run that a restart cut short goes on with the servers that are missing, and only those', async () => {
    const bm = bots([guild('1'), guild('2'), guild('3')]);
    const db = backupsDb([['1', SUNDAY + 1000, 'Auto Weekly — 2026-12-13'], ['2', SUNDAY - 1000, 'Auto Weekly — 2026-12-06']]);
    assert.deepEqual(await run(bm, db, SUNDAY + 10 * 60_000), { made: 2, failed: 0 });
    assert.deepEqual(db.saved.slice(2).map(s => [s[0], s[2]]), [['2', 'Auto Weekly — 2026-12-13'], ['3', 'Auto Weekly — 2026-12-13']]);
    assert.deepEqual(await run(bm, db, SUNDAY + 15 * 60_000), { made: 0, failed: 0 }, 'nothing twice');
});

test('a server the bot joined is saved minutes later, under its own name, and never pruned', async () => {
    const now = at('2026-12-15T10:06:00Z');
    const bm = bots([guild('1', '2026-12-15T10:00:00Z')]);
    const db = backupsDb();
    await run(bm, db, now);
    assert.deepEqual(db.saved.map(s => s[2]), ['First backup — 2026-12-15']);
    for (const week of [1, 2, 3, 4, 5]) await run(bm, db, SUNDAY + week * 7 * 86_400_000 + 1000);
    assert.equal(db.deleted.length, 1, 'one weekly copy too many');
    assert.ok(!db.deleted.includes(now));
});

test('the bot that serves a server makes its backup, and nothing runs while bots are still logging in', async () => {
    const main = guild('1'); const own = guild('1');
    const bm = bots([main], [own]);
    bm.serving.set('1', bm.clients.get('bot1'));
    const db = backupsDb();
    bm.isStarting = () => true;
    assert.deepEqual(await run(bm, db, SUNDAY), { made: 0, failed: 0 });
    bm.isStarting = () => false;
    await run(bm, db, SUNDAY);
    assert.equal(db.saved.length, 1);
    assert.equal(db.saved[0][3], own);
});

test('a server whose backup fails is tried again after an hour, the others go on', async () => {
    const bm = bots([guild('71'), guild('72')]);
    const db = backupsDb();
    let calls = 0;
    const snapshotOf = async (g) => { calls++; if (g.id === '71') throw new Error('no'); return { meta: {}, discord: { members: [] }, of: g }; };
    assert.deepEqual(await run(bm, db, SUNDAY, { snapshotOf }), { made: 1, failed: 1 });
    await run(bm, db, SUNDAY + 5 * 60_000, { snapshotOf });
    assert.equal(calls, 2, 'not every few minutes');
    assert.deepEqual(await run(bm, db, SUNDAY + 61 * 60_000), { made: 1, failed: 0 });
});
