// Backup restore drill (jobs/restore-drill.js): safety checks, backup choice, guard/throttle, judging row counts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
    SCRATCH_DB, assertScratchName, grantNeeded, localBackupTime, pickNewest, spaceNeeded, judgeTable, createGuard,
    summaryLine, findLatestBackup, runRestoreDrill,
} from '../jobs/restore-drill.js';

test('only ever the scratch database', () => {
    assert.equal(assertScratchName('cert_restore_drill', { prod: 'cert_CertiFriedUtility' }), 'cert_restore_drill');
    assert.throws(() => assertScratchName('cert_CertiFriedUtility'), /only restores into cert_restore_drill/);
    assert.throws(() => assertScratchName('cert_staging'), /refusing/);
    assert.throws(() => assertScratchName(SCRATCH_DB, { prod: SCRATCH_DB }), /equals production/);
});

test('the grant it asks for', () => {
    assert.equal(grantNeeded('cert_CertiFriedDB', '127.0.0.1'), 'GRANT ALL PRIVILEGES ON `cert_restore_drill`.* TO `cert_CertiFriedDB`@`127.0.0.1`;');
});

test('backup names and the newest of several sources', () => {
    assert.equal(localBackupTime('db_backup_2026-11-22_0300.sql.gz'), Date.UTC(2026, 10, 22, 3, 0));
    assert.equal(localBackupTime('db_backup_2026-11-22.sql.gz'), null);
    assert.equal(localBackupTime('notes.txt'), null);
    const n = pickNewest([{ source: 'local', at: 5 }, { source: 'r2', at: 9 }, { source: 'r2', at: NaN }, null]);
    assert.equal(n.source, 'r2');
    assert.equal(pickNewest([]), null);
});

test('findLatestBackup picks the newest local dump; the retired R2 source finds nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-drill-'));
    for (const f of ['db_backup_2026-11-08_0300.sql.gz', 'db_backup_2026-11-22_0300.sql.gz', 'db_backup_2026-11-15_0300.sql.gz', 'other.gz']) fs.writeFileSync(path.join(dir, f), 'x');
    const b = await findLatestBackup({ source: 'auto', env: {}, localDir: dir });
    assert.equal(b.name, 'db_backup_2026-11-22_0300.sql.gz');
    assert.equal(b.source, 'local');
    assert.equal(await findLatestBackup({ source: 'r2', localDir: dir }), null);
    assert.equal((await findLatestBackup({ source: 'local', localDir: dir })).name, 'db_backup_2026-11-22_0300.sql.gz');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('disk needed: 1.5 x production + 5 GB', () => {
    assert.equal(spaceNeeded(2 * 1024 ** 3), 8 * 1024 ** 3);
    assert.equal(spaceNeeded(0), 5 * 1024 ** 3);
});

test('row counts are judged against production at the backup time, allowing for writes since', () => {
    // with a created_at-like column
    assert.equal(judgeTable({ restored: 1000, atBackup: 1000, now: 1100 }).ok, true);
    assert.equal(judgeTable({ restored: 1000, atBackup: 990, now: 1050 }).ok, true, 'a few rows deleted since');
    assert.equal(judgeTable({ restored: 1000, atBackup: 800, now: 1000 }).ok, true, 'retention deleted 20% since, but production still has as many');
    assert.equal(judgeTable({ restored: 500, atBackup: 1000, now: 1100 }).ok, false, 'half missing');
    assert.equal(judgeTable({ restored: 0, atBackup: 3, now: 3 }).ok, true, 'tiny tables: small absolute slack');
    assert.equal(judgeTable({ restored: 5000, atBackup: 1000, now: 1000 }).ok, false, 'far more than production ever had');
    // without one: current count with room for growth
    assert.equal(judgeTable({ restored: 900, now: 1000 }).ok, true);
    assert.equal(judgeTable({ restored: 100, now: 1000 }).ok, false);
    assert.equal(judgeTable({ restored: NaN, now: 1 }).ok, false);
});

async function through(chunks, opts) {
    const out = [];
    const g = createGuard(opts);
    await pipeline(Readable.from(chunks.map(c => Buffer.from(c))), g, new Writable({ write(c, _e, cb) { out.push(String(c)); cb(); } }));
    return { text: out.join(''), bytes: g.stats.bytes };
}

test('the guard passes an ordinary single-database dump through unchanged', async () => {
    const dump = ['-- MariaDB dump\n/*!40101 SET NAMES utf8mb4 */;\nDROP TABLE IF EXISTS `a`;\nCREATE TABLE `a` (x int);\n',
        "INSERT INTO `a` VALUES (1),(2);\nINSERT INTO `notes` VALUES ('please USE `other` and CREATE DATABASE x');\n"];
    const r = await through(dump, { bytesPerSec: 0 });
    assert.equal(r.text, dump.join(''));
    assert.equal(r.bytes, Buffer.byteLength(dump.join('')));
});

test('the guard stops a dump that would switch database, even across chunk boundaries', async () => {
    await assert.rejects(through(['CREATE TABLE a (x int);\nUSE `cert_CertiFriedUtility`;\n'], { bytesPerSec: 0 }), /switches database/);
    await assert.rejects(through(['INSERT INTO a VALUES (1);\nCREATE DATA', 'BASE `x`;\n'], { bytesPerSec: 0 }), /switches database/);
    await assert.rejects(through(['\nDROP DATABASE cert_CertiFriedUtility;'], { bytesPerSec: 0 }), /switches database/);
});

test('the guard throttles to the configured rate', async () => {
    const slept = [];
    const g = createGuard({ bytesPerSec: 1000, sleep: async (ms) => { slept.push(ms); } });
    await pipeline(Readable.from([Buffer.alloc(500), Buffer.alloc(1500)]), g, new Writable({ write(_c, _e, cb) { cb(); } }));
    // (the fake sleep takes no time, so each wait is "until this many ms after the window started")
    assert.equal(slept.length, 2);
    assert.ok(slept[0] > 400 && slept[0] <= 500, `first wait ${slept[0]}`);
    assert.ok(slept[1] > 1900 && slept[1] <= 2000, `2000 bytes at 1000 B/s end 2 s after the start, waited ${slept[1]}`);
});

test('summary lines', () => {
    assert.equal(summaryLine({ ok: false, reason: 'no backup found' }), '[RestoreDrill] FAILED: no backup found');
    const ok = summaryLine({ ok: true, backup: { source: 'local', name: 'db_backup_2026-11-22_0300.sql.gz', at: Date.UTC(2026, 10, 22, 3) }, restoreSeconds: 300,
        tables: { restored: 890, prod: 891 }, migrations: { restored: 170, restoredNewest: '492_x.js', prod: 170 }, checked: [1, 2, 3] });
    assert.match(ok, /^\[RestoreDrill\] OK: local backup db_backup_2026-11-22_0300\.sql\.gz \(2026-11-22T03:00:00\.000Z\) restored into cert_restore_drill in 300s; 890\/891 tables/);
});

test('the drill fails cleanly (logged, never thrown) without database settings', async () => {
    const lines = [];
    const r = await runRestoreDrill({ env: {}, log: { info: (m) => lines.push(['info', m]), error: (m) => lines.push(['error', m]) } });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'DB_USER / DB_NAME are not set');
    assert.deepEqual(lines, [['error', '[RestoreDrill] FAILED: DB_USER / DB_NAME are not set']]);
});
