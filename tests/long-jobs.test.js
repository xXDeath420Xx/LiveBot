import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimJob, jobState } from '../core/long-jobs.js';
import { fakeJobs } from './fixtures/fake-long-jobs.js';
import { fakeGuild } from './fixtures/fake-discord-guild.js';
import { fakeSettingsDb } from './fixtures/fake-settings-db.js';
import * as one from '../core/backup-restore.js';

/*
 * COM-6: the dashboard is two processes. While one restored a backup, the other said "Restore interrupted" and offered
 * Resume, which started a second restore beside the first. The place of a running job is in the database now.
 */

const G = '100000000000000001';

test('one job at a time; when it ends, the next one gets the place', async () => {
    const jobs = fakeJobs();
    const a = await jobs.claimJob('backup-restore', G);
    assert.equal(await jobs.claimJob('backup-restore', G), null);
    assert.ok(await jobs.claimJob('backup-restore', '100000000000000002'), 'another server is another place');
    assert.equal((await jobs.jobState('backup-restore', G)).running, true);
    await a.finish('done');
    const state = await jobs.jobState('backup-restore', G);
    assert.deepEqual([state.running, state.outcome, state.runId], [false, 'done', a.runId]);
    const b = await jobs.claimJob('backup-restore', G);
    assert.notEqual(b.runId, a.runId);
    await b.finish('done');
});

test('signs of life keep the place; a job without them is over after a minute, and knows it lost', async () => {
    const jobs = fakeJobs({ signMs: 5 });
    const a = await jobs.claimJob('x', G);
    jobs.clock.now += 59_000;
    await new Promise(r => setTimeout(r, 40));   // a few signs
    jobs.clock.now += 59_000;
    assert.equal((await jobs.jobState('x', G)).running, true);
    assert.equal(a.lost(), false);
    await a.finish('done');

    const dead = fakeJobs();   // signs hourly: as if the process had died
    const old = await dead.claimJob('x', G);
    dead.clock.now += 61_000;
    assert.equal((await dead.jobState('x', G)).running, false);
    const next = await dead.claimJob('x', G);
    assert.ok(next);
    await old.finish('late');
    assert.equal((await dead.jobState('x', G)).running, true, 'the old run cannot end the new one');
    await next.finish('done');

    const taken = fakeJobs({ signMs: 5 });
    const mine = await taken.claimJob('x', G);
    taken.rows.get(`x|${G}`).run_id = 'somebody else';
    await new Promise(r => setTimeout(r, 40));
    assert.equal(mine.lost(), true);
    await mine.finish('failed');
});

test('before the migration has run a job still starts, known to its own process only', async () => {
    const db = { execute: async () => { throw Object.assign(new Error('no table'), { code: 'ER_NO_SUCH_TABLE' }); } };
    const job = await claimJob('x', G, { db });
    assert.equal(job.lost(), false);
    await job.finish('done');
    assert.equal(await jobState('x', G, { db }), null);
    await assert.rejects(claimJob('x', G, { db: { execute: async () => { throw new Error('database gone'); } } }), /database gone/);
});

// ── the restore, seen by two processes: the same module loaded twice, sharing the run files and the table ──

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'long-jobs-'));
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
const two = await import('../core/backup-restore.js?second-process');
one.setRunDir(dir); two.setRunDir(dir);
const pool = fakeSettingsDb({ reaction_role_panels: { key: ['id'], rows: [] }, reaction_role_mappings: { key: ['id'], rows: [] } });
const backupRow = { id: 7, snapshot_name: 'Auto Weekly', snapshot_json: JSON.stringify({ version: 5, discord: {
    roles: [{ id: '200000000000000001', name: 'Mod', color: '#000000', position: 5, permissions: '0' }, { id: '200000000000000002', name: 'Fan', color: '#000000', position: 4, permissions: '0' }],
    members: [], categories: [], channels: [] } }) };

test('while one process restores, the other sees it running and refuses a second restore', async () => {
    const jobs = fakeJobs();
    const guild = fakeGuild({ id: G });
    let go; const gate = new Promise(r => { go = r; });
    let steps = 0;
    const start = (mod, extra = {}) => mod.startRestore({ guild, backupRow, source: 'test', deps: { pool, jobs, pace: 1, sleep: () => (steps++ ? Promise.resolve() : gate), ...extra } });
    const first = await start(one);
    assert.equal(first.ok, true, first.error);
    await new Promise(r => setTimeout(r, 20));
    assert.equal((await two.runStatus(G, { jobs })).status, 'running', 'not "interrupted"');
    assert.equal(await two.isRestoring(G, { jobs }), true);
    const resumed = await two.startRestore({ guild, backupRow, resume: true, source: 'test', deps: { jobs } });
    assert.deepEqual([resumed.ok, resumed.error], [false, 'A restore is already running for this server.']);
    assert.equal((await start(two)).ok, false);
    go();
    assert.equal((await first.done).status, 'done');
    assert.equal(await two.isRestoring(G, { jobs }), false);
    assert.equal((await two.runStatus(G, { jobs })).status, 'done');
    assert.equal([...guild.roles.cache.values()].filter(r => r.name === 'Mod').length, 1);
});

test('two people confirm at the same moment: one restore starts', async () => {
    const jobs = fakeJobs();
    const guild = fakeGuild({ id: G });
    const deps = { pool, jobs, pace: 0, sleep: async () => {} };
    const both = await Promise.all([one, two].map(m => m.startRestore({ guild, backupRow, source: 'test', deps })));
    assert.deepEqual(both.map(r => r.ok).sort(), [false, true]);
    await both.find(r => r.ok).done;
    assert.equal(guild.calls.filter(c => c[0] === 'createRole').length, 2);
});

test('after a restart the run shows as interrupted, and only then it can be resumed', async () => {
    const jobs = fakeJobs();
    const guild = fakeGuild({ id: G });
    await jobs.claimJob('backup-restore', G);   // the process that ran it is gone; its last sign is recent
    one.saveRun({ runId: 'r', guildId: G, backupId: 7, backupName: 'Auto Weekly', status: 'running', completed: [], failed: [], idMap: {}, log: [], options: {} });
    assert.equal((await two.runStatus(G, { jobs })).status, 'running');
    jobs.clock.now += 61_000;
    assert.equal((await two.runStatus(G, { jobs })).status, 'interrupted');
    const r = await two.startRestore({ guild, backupRow, resume: true, source: 'test', deps: { pool, jobs, pace: 0, sleep: async () => {} } });
    assert.equal(r.ok, true, r.error);
    assert.equal((await r.done).status, 'done');
});

test('a restore that has been taken over stops before its next step', async () => {
    const jobs = fakeJobs();
    const claim = jobs.claimJob;
    let lost = false;
    jobs.claimJob = async (...a) => ({ ...await claim(...a), lost: () => lost });
    const guild = fakeGuild({ id: G });
    const r = await one.startRestore({ guild, backupRow, source: 'test', deps: { pool, jobs, pace: 0, sleep: async () => {}, onProgress: () => { lost = true; } } });
    const run = await r.done;
    assert.equal(run.status, 'failed');
    assert.match(run.error, /lost its place/);
    assert.equal(guild.calls.length, 1);
});
