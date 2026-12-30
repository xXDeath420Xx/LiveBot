import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

/*
 * The CI and dependency tooling (2026-11-21): the DB job (migrations from scratch, DB test lists, boot test), the
 * dependency check, the Playwright staging smoke wired into scripts/deploy.sh, and the Renovate policy.
 * DB-free: runs in tests/ci-list.txt.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const listed = (f) => read(f).split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);

test('migrate-from-scratch refuses anything but a throwaway cf_ci database, before it connects', () => {
    const run = (env) => spawnSync(process.execPath, [path.join(root, 'scripts/ci/migrate-from-scratch.mjs')],
        { env: { PATH: process.env.PATH, DB_HOST: '127.0.0.1', DB_USER: 'x', DB_PASSWORD: 'x', ...env }, encoding: 'utf8', timeout: 20000 });
    for (const env of [{ DB_NAME: 'cf_ci' }, { CF_CI_SCRATCH_DB: '1', DB_NAME: 'certifried' }, { CF_CI_SCRATCH_DB: '1', DB_NAME: 'cert_staging' }]) {
        const r = run(env);
        assert.equal(r.status, 2, JSON.stringify(env));
        assert.match(r.stderr, /refusing/);
    }
});

test('known-broken migrations exist and say why; the list may only shrink', () => {
    const lines = read('scripts/ci/migrations-known-broken.txt').split('\n').filter((l) => l && !l.startsWith('#'));
    assert.ok(lines.length > 0 && lines.length <= 13, `${lines.length} known-broken migrations (baseline 13)`);
    for (const l of lines) {
        const [file, ...why] = l.split(/\s+/);
        assert.ok(fs.existsSync(path.join(root, 'migrations', file)), `${file} exists`);
        assert.ok(why.join(' ').length > 10, `${file} has a reason`);
    }
    const src = read('scripts/ci/migrate-from-scratch.mjs');
    assert.match(src, /unexpected\.length \|\| fixed\.length \? 1 : 0/, 'fails on a new failure and on a listed one that now passes');
});

test('the CI seed holds only reference rows and clearly invented fixtures', () => {
    const seed = read('tests/db/ci-seed.sql');
    const tables = [...seed.matchAll(/^INSERT (?:IGNORE )?INTO `?(\w+)`?/gm)].map((m) => m[1]);
    assert.deepEqual([...new Set(tables)].sort(), ['achievements', 'twitch_role_sync_config']);
    assert.match(seed, /'ci_fixture_broadcaster', '\{"ci_fixture":"not a token"\}'/);
    const base = read('tests/db/baseline-schema.sql');
    assert.doesNotMatch(base, /^INSERT/m, 'baseline is schema only');
    assert.ok((base.match(/^CREATE TABLE IF NOT EXISTS/gm) || []).length > 300);
});

test('every DB test list entry exists, lists do not overlap, and the DB lists stay out of tests/ci-list.txt', () => {
    const free = new Set(listed('tests/ci-list.txt'));
    const db = listed('tests/ci-db-list.txt');
    const q = listed('tests/ci-db-quarantine.txt');
    for (const f of [...db, ...q]) {
        assert.ok(fs.existsSync(path.join(root, f)), `${f} exists`);
        assert.ok(!free.has(f), `${f} is not also in tests/ci-list.txt`);
    }
    assert.equal(new Set([...db, ...q]).size, db.length + q.length, 'no file in both DB lists');
    for (const l of read('tests/ci-db-quarantine.txt').split('\n').filter((x) => x.startsWith('tests/'))) {
        assert.match(l, /#\s*\S.{15,}/, `quarantined with a reason: ${l.split(/\s/)[0]}`);
    }
});

test('the CI workflow has the DB job (MariaDB 11.8 in the job), the dependency check and the boot test', () => {
    const ci = read('.forgejo/workflows/ci.yml');
    assert.match(ci, /^ {2}db:$/m);
    assert.match(ci, /bash scripts\/ci\/ci-mariadb\.sh/);
    assert.match(read('scripts/ci/ci-mariadb.sh'), /deb\.mariadb\.org\/11\.8\//);
    assert.match(ci, /node scripts\/ci\/migrate-from-scratch\.mjs/);
    assert.match(ci, /run-test-files\.sh tests\/ci-db-list\.txt/);
    assert.match(ci, /run-test-files\.sh tests\/ci-db-quarantine\.txt .*\|\| echo/);
    assert.match(ci, /node scripts\/ci\/boot-test\.mjs/);
    assert.match(ci, /node scripts\/ci\/check-deps\.mjs/);
    assert.doesNotMatch(ci, /BOT_ENCRYPTION_KEY: [0-9a-f]{32}/, 'no fixed key in the workflow');
});

test('check-deps: an import that is undeclared and not installed fails; declared and installed passes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-check-deps-'));
    try {
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 't', dependencies: { okpkg: '1.0.0' } }));
        fs.mkdirSync(path.join(dir, 'node_modules', 'okpkg'), { recursive: true });
        fs.writeFileSync(path.join(dir, 'node_modules', 'okpkg', 'package.json'), '{"name":"okpkg","version":"1.0.0"}');
        fs.mkdirSync(path.join(dir, 'routes'));
        const imp = (what, from) => `${'imp'}ort ${what} from '${from}';\n`; // built at run time: check-deps scans this file too
        fs.writeFileSync(path.join(dir, 'routes', 'a.js'), imp('ok', 'okpkg') + imp('fs', 'node:fs') + imp('x', './x.js'));
        execFileSync('git', ['init', '-q'], { cwd: dir });
        execFileSync('git', ['add', 'package.json', 'routes/a.js'], { cwd: dir });
        const run = () => spawnSync(process.execPath, [path.join(root, 'scripts/ci/check-deps.mjs')], { env: { ...process.env, CF_CHECK_DEPS_ROOT: dir }, encoding: 'utf8' });
        let r = run();
        assert.equal(r.status, 0, r.stdout + r.stderr);
        fs.writeFileSync(path.join(dir, 'routes', 'b.js'), imp('rateLimit', 'express-rate-limit'));
        execFileSync('git', ['add', 'routes/b.js'], { cwd: dir });
        r = run();
        assert.equal(r.status, 1);
        assert.match(r.stdout, /routes\/b\.js: 'express-rate-limit' is not declared in package\.json and is not installed/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('deploy.sh: ship waits for CI, the staging smoke runs the Playwright browser smoke and posts staging/smoke', () => {
    const d = read('scripts/deploy.sh');
    execFileSync('bash', ['-n', path.join(root, 'scripts/deploy.sh')]);
    assert.match(d, /staging_e2e "\$sha" \|\|/);
    assert.match(d, /post_status "\$sha" success/);
    assert.match(d, /context:"staging\/smoke"/);
    assert.match(d, /sleep 5; wait_ci "\$sha"\n {4}staging_locked "\$sha" \|\| die/);   // staging queue (2026-11-22)
    assert.match(d, /merge -q --ff-only origin\/main/, 'fast-forward only after a merged PR');
    execFileSync('bash', ['-n', path.join(root, 'scripts/ci/staging-e2e.sh')]);
    const e2e = read('scripts/ci/staging-e2e.sh');
    assert.match(e2e, /--env-file "\$envf"/, 'credentials reach the container through a 600 env file, not argv');
    assert.doesNotMatch(e2e, /echo[^\n]*\$STAGING_PASSWORD|cat "\$CREDS"/, 'never prints the credentials');
    const spec = read('tests/e2e-staging/staging-smoke.spec.mjs');
    for (const t of ["'dark'", "'light'", "'sand'"]) assert.ok(spec.includes(t), `theme ${t}`);
    assert.match(spec, /status\(\) >= 500/);
    assert.match(spec, /m\.type\(\) !== 'error'/);
});

test('Renovate policy: exact pins, 14-day minimum age, weekly grouped minor/patch, separate majors, Renovate merges nothing', () => {
    const cfg = createRequire(import.meta.url)(path.join(root, 'scripts/renovate/config.cjs'));
    assert.equal(cfg.platform, 'forgejo');
    assert.deepEqual(cfg.repositories, ['certifried/CertiFriedUtility', 'certifried/yourmafia-v3']);
    assert.equal(cfg.rangeStrategy, 'pin');
    assert.equal(cfg.minimumReleaseAge, '14 days');
    assert.equal(cfg.internalChecksFilter, 'strict');
    assert.equal(cfg.automerge, false);
    assert.equal(cfg.platformAutomerge, false);
    assert.equal(cfg.separateMajorMinor, true);
    assert.equal(cfg.requireConfig, 'ignored', 'a branch cannot loosen the policy');
    assert.deepEqual(cfg.schedule, ['* 0-5 * * 1']);
    const groups = cfg.packageRules.filter((r) => r.groupName);
    assert.ok(groups.some((r) => r.groupSlug === 'minor-patch' && r.matchUpdateTypes.join() === 'minor,patch'));
    assert.ok(groups.some((r) => r.groupSlug === 'small'), 'the ones scripts/deploy.sh small-updates takes over: tests/small-updates.test.js');
    assert.ok(groups.some((r) => r.groupSlug === 'studio-minor-patch' && r.matchFileNames.includes('desktop/studio/**')));
    assert.ok(!groups.some((r) => (r.matchUpdateTypes || []).includes('major')), 'majors are never grouped');
    assert.ok(!cfg.packageRules.some((r) => r.automerge), 'no rule turns automerge on');
    execFileSync('bash', ['-n', path.join(root, 'scripts/renovate/run.sh')]);
    const run = read('scripts/renovate/run.sh');
    assert.match(run, /IMAGE=ghcr\.io\/renovatebot\/renovate:\d+\.\d+\.\d+-full/, 'image pinned to an exact version');
    assert.match(run, /stat -c %a "\$TOKEN_FILE"\)" = 600/);
});
