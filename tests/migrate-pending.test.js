/*
 * migrations/run.js batch mode (2026-11-22): scripts/deploy.sh applies pending migrations to STAGING before each
 * staging restart with `--pending-after=<floor> --require-db=<staging db>`. Pure selection and argument checks;
 * no database is opened (a bad batch call is refused before the pool is imported).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { selectPending, migrationNumber } from '../migrations/run.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('selectPending: unrecorded files above the floor, in name order; .sql listed for hand-apply', () => {
    const files = ['run.js', '321_old.js', '477_floor.js', '478_a.js', '478_b.js', '479_c.sql', '480_d.js', '490_e.js', 'README.md'];
    const done = new Set(['478_b.js', '490_e.js']);
    assert.deepEqual(selectPending(files, done, 477), { run: ['478_a.js', '480_d.js'], byHand: ['479_c.sql'] });
    assert.deepEqual(selectPending(files, new Set(), 490), { run: [], byHand: [] });
    assert.equal(migrationNumber('489_voice_pins.js'), 489);
    assert.ok(Number.isNaN(migrationNumber('run.js')));
});

const run = (...args) => spawnSync(process.execPath, ['migrations/run.js', ...args], {
    cwd: root, encoding: 'utf8', timeout: 20000, env: { ...process.env, DB_HOST: '203.0.113.1', DB_NAME: 'never_opened' },
});

test('batch mode refuses without --require-db, with a bad floor, or with a migration name, before connecting', () => {
    const noDb = run('--pending-after=477');
    assert.equal(noDb.status, 1);
    assert.match(noDb.stderr, /needs --require-db/);
    assert.doesNotMatch(noDb.stdout + noDb.stderr, /connected/i);
    const bad = run('--pending-after=abc', '--require-db=x');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /needs a migration number/);
    const both = run('489_voice_pins.js', '--pending-after=477', '--require-db=x');
    assert.equal(both.status, 1);
    assert.match(both.stderr, /either one migration name or --pending-after/);
});

test('deploy.sh runs the staging migrations from the staging tree with the DB guard, before restarting staging', () => {
    const sh = fs.readFileSync(path.join(root, 'scripts/deploy.sh'), 'utf8');
    const fn = sh.slice(sh.indexOf('staging_migrate() {'), sh.indexOf('staging_deploy() {'));
    assert.match(fn, /cd "\$STAGING" && env -u DB_HOST -u DB_PORT -u DB_NAME -u DB_USER -u DB_PASSWORD/);
    assert.match(fn, /--pending-after="\$after" --require-db="\$sdb"/);
    assert.match(fn, /\[ "\$sdb" != "\$pdb" \]/, 'refuses when staging names production\'s database');
    assert.doesNotMatch(fn, /cd "\$PROD"/, 'never runs from the production tree');
    const deploy = sh.slice(sh.indexOf('staging_deploy() {'));
    assert.ok(deploy.indexOf('staging_migrate ') > 0 && deploy.indexOf('staging_migrate ') < deploy.indexOf('systemctl restart cf-staging.target'));
});
