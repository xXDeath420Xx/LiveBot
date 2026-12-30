// scripts/deploy.sh build_activities and build_greenhouse: promote, staging deploy and rollback rebuild frontend/activities/dist and
// frontend/greenhouse/dist when their inputs changed (dist/ is not in git; the dashboard reads both per page load, so no restart is
// involved). The game's page was built by hand until 29 December 2026, and nobody had done it for five weeks.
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

test("the game's page is built wherever the Activity page is, and after a rollback too", () => {
    const part = (from, to) => deploy.slice(deploy.indexOf(from), deploy.indexOf(to));
    assert.match(part('promote() {', 'rollback() {'), /build_greenhouse "\$PROD" "\$base" "\$sha" "\$\(prod_node_bin\)"/);
    const staging = part('staging_deploy() {', 'post_status() {');
    assert.match(staging, /build_greenhouse "\$STAGING" "\$before" "\$sha"/);
    assert.ok(staging.indexOf('build_greenhouse') < staging.indexOf('staging_smoke "$sha"'), 'before the smoke test');
    const back = deploy.slice(deploy.indexOf('rollback() {'));
    assert.match(back.slice(0, back.indexOf('\n}\n')), /build_activities "\$PROD" "\$from" "\$sha".*build_greenhouse "\$PROD" "\$from" "\$sha"/);
});

test('build_greenhouse builds only when the game or the colours of the site changed, or nothing is built yet; a failed build is said', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-gh-'));
    try {
        const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
        const git = (...a) => execFileSync('git', ['-C', dir, ...a], { env, stdio: 'pipe' }).toString().trim();
        const put = (file, text) => { fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
        const commit = (file, text) => { put(file, text); git('add', '.'); git('commit', '-qm', file); return git('rev-parse', 'HEAD'); };
        put('.gitignore', 'dist/\nbuilds.txt\n');
        put('frontend/greenhouse/build.mjs', `import fs from 'node:fs';
            if (fs.readFileSync('frontend/greenhouse/src/main.js', 'utf8').includes('broken')) process.exit(1);
            fs.appendFileSync('builds.txt', 'x'); fs.mkdirSync('frontend/greenhouse/dist/web', { recursive: true });
            fs.writeFileSync('frontend/greenhouse/dist/web/index.html', '<script src="/greenhouse/assets/app.0123abcdef.js"></script>');`);
        put('dashboard/public/css/cf-ui.css', 'a{}');
        git('init', '-q');
        const a = commit('frontend/greenhouse/src/main.js', 'v1');
        const run = (old, neu) => spawnSync('bash', ['-c', `LOG=/dev/null; log() { echo "$*"; }; ${fnSrc}\nbuild_greenhouse "$1" "$2" "$3" "$4"`, 'x', dir, old, neu, path.dirname(process.execPath)], { encoding: 'utf8' });
        const builds = () => (fs.existsSync(path.join(dir, 'builds.txt')) ? fs.readFileSync(path.join(dir, 'builds.txt'), 'utf8').length : 0);

        const first = run(a, a);
        assert.equal(first.status, 0); assert.equal(builds(), 1, 'nothing built yet');
        assert.match(first.stdout, /frontend\/greenhouse built: app\.0123abcdef\.js/);
        const b = commit('other.js', '2');
        assert.equal(run(a, b).status, 0); assert.equal(builds(), 1, 'something else changed');
        const c = commit('frontend/greenhouse/src/main.js', 'v2');
        assert.equal(run(b, c).status, 0); assert.equal(builds(), 2, 'the game changed');
        const d = commit('dashboard/public/css/cf-ui.css', 'b{}');
        assert.equal(run(c, d).status, 0); assert.equal(builds(), 3, 'the colours of the site are copied into the page');
        const e = commit('frontend/greenhouse/src/main.js', 'broken');
        assert.equal(run(d, e).status, 1, 'a build that fails is no success');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('esbuild is declared, exactly, and still builds the game page for its oldest browser', async () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.match(pkg.devDependencies.esbuild, /^\d+\.\d+\.\d+$/, 'it used to come along with another package, in whatever version that asked for');
    assert.equal(pkg.overrides.esbuild, '$esbuild', 'one copy for everybody');
    const build = fs.readFileSync(new URL('../frontend/greenhouse/build.mjs', import.meta.url), 'utf8');
    const target = [...build.match(/target: \[([^\]]+)\]/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    assert.ok(target.includes('safari14'));
    const { transform } = await import('esbuild');
    await transform('const f = ({ a, b = 1 }) => a + b; for (const [k, v] of x) f({ a: k, b: v });', { target, logLevel: 'silent' });
});
