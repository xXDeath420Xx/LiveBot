// scripts/deploy.sh build_activities: promote and staging deploy rebuild frontend/activities/dist when its inputs changed
// (dist/ is not in git; the dashboard reads dist/manifest.json per page load, so no restart is involved).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const deploy = fs.readFileSync(new URL('../scripts/deploy.sh', import.meta.url), 'utf8');
const fnSrc = deploy.slice(deploy.indexOf('ACTIVITY_INPUTS='), deploy.indexOf('# ---------------------------------------------------------------- staging'));

test('promote and staging deploy both build the Activity page', () => {
    const promote = deploy.slice(deploy.indexOf('promote() {'), deploy.indexOf('rollback() {'));
    assert.match(promote, /build_activities "\$PROD" "\$base" "\$sha" "\$\(prod_node_bin\)"/);
    assert.ok(promote.indexOf('apply_apps $apps') < promote.indexOf('build_activities'), 'after the new tree is live');
    const staging = deploy.slice(deploy.indexOf('staging_deploy() {'), deploy.indexOf('post_status() {'));
    assert.match(staging, /build_activities "\$STAGING" "\$before" "\$sha"/);
    assert.ok(staging.indexOf('build_activities') < staging.indexOf('staging_smoke "$sha"'), 'before the smoke test');
});

test('build_activities builds only when frontend/activities (or its inputs) changed, or nothing is built yet', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-act-'));
    try {
        const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
        const git = (...a) => execFileSync('git', ['-C', dir, ...a], { env, stdio: 'pipe' }).toString().trim();
        fs.mkdirSync(path.join(dir, 'frontend/activities/src'), { recursive: true });
        fs.mkdirSync(path.join(dir, 'frontend/activities/node_modules'));
        fs.writeFileSync(path.join(dir, '.gitignore'), 'frontend/activities/dist/\nfrontend/activities/node_modules/\nbuilds.txt\n');
        // a stand-in build: counts its runs and writes the manifest the real one writes
        fs.writeFileSync(path.join(dir, 'frontend/activities/build.mjs'),
            "import fs from 'node:fs'; fs.appendFileSync('builds.txt', 'x'); fs.mkdirSync('frontend/activities/dist', { recursive: true }); fs.writeFileSync('frontend/activities/dist/manifest.json', JSON.stringify({ js: 'app.1.js' }));\n");
        fs.writeFileSync(path.join(dir, 'frontend/activities/src/main.js'), 'v1\n');
        fs.writeFileSync(path.join(dir, 'other.js'), '1\n');
        git('init', '-q'); git('add', '.'); git('commit', '-qm', 'a');
        const a = git('rev-parse', 'HEAD');
        const run = (old, neu) => spawnSync('bash', ['-c', `LOG=/dev/null; log() { :; }; ${fnSrc}\nbuild_activities "$1" "$2" "$3" "$4"`, 'x', dir, old, neu, path.dirname(process.execPath)], { encoding: 'utf8', env });
        const builds = () => (fs.existsSync(path.join(dir, 'builds.txt')) ? fs.readFileSync(path.join(dir, 'builds.txt'), 'utf8').length : 0);

        assert.equal(run(a, a).status, 0); assert.equal(builds(), 1, 'no dist yet: built');
        fs.writeFileSync(path.join(dir, 'other.js'), '2\n'); git('commit', '-qam', 'b');
        const b = git('rev-parse', 'HEAD');
        assert.equal(run(a, b).status, 0); assert.equal(builds(), 1, 'unrelated change: not built');
        fs.writeFileSync(path.join(dir, 'frontend/activities/src/main.js'), 'v2\n'); git('commit', '-qam', 'c');
        const c = git('rev-parse', 'HEAD');
        assert.equal(run(b, c).status, 0); assert.equal(builds(), 2, 'activities changed: built');
        assert.equal(run('', c).status, 0); assert.equal(builds(), 3, 'no previous tag: built');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
