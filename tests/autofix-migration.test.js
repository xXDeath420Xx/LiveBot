import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { up, down, RETENTION, autofixDdl } from '../migrations/512_autofix.js';

const STATUSES = ['proposed', 'approved', 'shipping', 'shipped', 'failed', 'skipped', 'expired', 'no_fix', 'needs_owner'];

test('migration exports up, down and the retention registry (2 tables, 400 days)', () => {
    assert.equal(typeof up, 'function');
    assert.equal(typeof down, 'function');
    assert.equal(RETENTION.length, 2);
    assert.deepEqual(RETENTION.map((r) => [r[0], r[1], r[2]]), [['autofix_runs', 'started_at', 400], ['autofix_items', 'created_at', 400]]);
});

test('autofixDdl builds both tables with the bin signature collation and all nine statuses', () => {
    const [runs, items] = autofixDdl('');
    assert.match(runs, /CREATE TABLE IF NOT EXISTS `autofix_runs`/);
    assert.match(items, /CREATE TABLE IF NOT EXISTS `autofix_items`/);
    for (const col of ['started_at', 'finished_at', 'days JSON', 'candidates JSON', "ENUM('running','done','failed')", 'note VARCHAR(500)']) {
        assert.ok(runs.includes(col), `runs ${col}`);
    }
    assert.match(items, /signature VARCHAR\(200\) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin/);
    assert.ok(items.includes(`status ENUM(${STATUSES.map((s) => `'${s}'`).join(',')})`));
    for (const col of ['run_id INT', 'day DATE', "ENUM('warn','error')", "ENUM('fix','no_fix','needs_owner')", 'branch VARCHAR(64)', 'sha CHAR(40)', 'files JSON', 'tests JSON', 'dm_channel_id VARCHAR(20)', 'dm_message_id VARCHAR(20)', 'KEY idx_signature (signature)', 'KEY idx_status (status)']) {
        assert.ok(items.includes(col), `items ${col}`);
    }
});

test('autofixDdl honours a throwaway prefix', () => {
    const [runs, items] = autofixDdl('t_');
    assert.ok(runs.includes('`t_autofix_runs`') && items.includes('`t_autofix_items`'));
});

test('up creates both tables idempotently and registers retention when the policy table exists', async () => {
    const queries = [];
    const db = { async query(sql, params) { queries.push([sql, params]); return [sql.includes('information_schema') ? [{ 1: 1 }] : []]; } };
    await up(db);
    assert.equal(queries.filter(([s]) => /CREATE TABLE IF NOT EXISTS/.test(s)).length, 2);
    const ins = queries.filter(([s]) => s.includes('INSERT INTO data_retention_policy'));
    assert.equal(ins.length, 2);
    assert.deepEqual(ins.map(([, p]) => [p[0], p[1], p[2]]), [['autofix_runs', 'started_at', 400], ['autofix_items', 'created_at', 400]]);
});

test('up skips retention when the policy table is absent', async () => {
    const queries = [];
    const db = { async query(sql, params) { queries.push([sql, params]); return [[]]; } };
    await up(db);
    assert.equal(queries.filter(([s]) => s.includes('INSERT INTO data_retention_policy')).length, 0);
});

test('down drops items before runs and clears retention rows', async () => {
    const queries = [];
    const db = { async query(sql, params) { queries.push([sql, params]); return [[{ 1: 1 }]]; } };
    await down(db);
    const drops = queries.map(([s]) => s).filter((s) => s.startsWith('DROP TABLE'));
    assert.deepEqual(drops, ['DROP TABLE IF EXISTS `autofix_items`', 'DROP TABLE IF EXISTS `autofix_runs`']);
    assert.ok(queries.some(([s]) => s.startsWith('DELETE FROM data_retention_policy')));
});
