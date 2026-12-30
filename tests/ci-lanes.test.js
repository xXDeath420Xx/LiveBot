/* scripts/ci/run-test-files.sh: the files of a list run on their own, several at a time, and none is lost, whatever happens to one of them. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/ci/run-test-files.sh');
const { NODE_TEST_CONTEXT, ...ENV } = process.env;   // set inside a test run, and node --test runs nothing where it is

/** A project folder with these test files, and stand-ins for mariadb and mariadb-dump that note what they are asked (in one write: the lanes ask at the same time). */
function project(files) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-lanes-'));
    fs.mkdirSync(path.join(dir, 'tests/fixtures'), { recursive: true }); fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'tests/fixtures/flush-before-exit.js'), '');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, `tests/${name}.test.js`), `import test from 'node:test';\nimport fs from 'node:fs';\n${body}`);
    fs.writeFileSync(path.join(dir, 'list.txt'), `# a comment\n\n${Object.keys(files).map((n) => `tests/${n}.test.js   # why`).join('\n')}\n`);
    fs.writeFileSync(path.join(dir, 'bin/mariadb'), `#!/bin/bash\nall=$(mktemp); cat > $all; cat $all >> ${dir}/sql.log; rm $all\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, 'bin/mariadb-dump'), '#!/bin/bash\necho "CREATE TABLE t (id int);"\n', { mode: 0o755 });
    const run = (...args) => spawnSync('bash', [script, 'list.txt', ...args], { cwd: dir, encoding: 'utf8', timeout: 60_000,
        env: { ...ENV, PATH: `${dir}/bin:${process.env.PATH}`, CF_CI_SCRATCH_DB: '1', DB_HOST: '127.0.0.1', DB_USER: 'u', DB_PASSWORD: 'p', DB_NAME: 'cf_ci' } });
    return { dir, run, read: (f) => fs.readFileSync(path.join(dir, f), 'utf8'), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
/** A file that notes where it ran. It ends when `lanes` lanes have noted something, so that on a busy machine no lane takes the files of one that starts late. */
const says = (name, lanes = 1) => `test('x', async () => {
    fs.appendFileSync('seen.log', '${name} ' + process.env.DB_NAME + ' ' + process.env.TMPDIR + '\\n');
    const seen = () => new Set(fs.readFileSync('seen.log', 'utf8').trim().split('\\n').map((l) => l.split(' ')[1])).size;
    while (seen() < ${lanes}) await new Promise((r) => setTimeout(r, 20));
});`;

test('lanes: every file runs once, each lane in its own database and temp folder', () => {
    const p = project(Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((n) => [n, says(n, 3)])));
    const r = p.run('30', '3');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^lanes: 3, 2 database copies in \d+s$/m); assert.match(r.stdout, /^files: 7 passed, 0 failed$/m);
    const seen = p.read('seen.log').trim().split('\n').map((l) => l.split(' '));
    assert.deepEqual(seen.map((s) => s[0]).sort(), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    assert.deepEqual([...new Set(seen.map((s) => s[1]))].sort(), ['cf_ci', 'cf_ci_2', 'cf_ci_3']);
    for (const db of ['cf_ci', 'cf_ci_2', 'cf_ci_3']) assert.equal(new Set(seen.filter((s) => s[1] === db).map((s) => s[2])).size, 1, 'one temp folder per lane');
    assert.equal(new Set(seen.map((s) => s[2])).size, 3);
    const sql = p.read('sql.log');
    for (const n of [2, 3]) assert.ok(sql.includes(`CREATE DATABASE \`cf_ci_${n}\``) && sql.includes(`USE \`cf_ci_${n}\`;\nCREATE TABLE t`));
    p.done();
});

test('a failing, a hanging and a broken file are each reported, and the others still run', () => {
    const p = project({
        good: says('good'),
        wrong: "test('adds up', () => { throw new Error('two and two is five'); });",
        stuck: "test('waits', async () => { await new Promise((r) => setTimeout(r, 60000)); });",
        broken: "import './not-there.js';",
        last: says('last'),
    });
    const r = p.run('4', '2');
    assert.equal(r.status, 1);
    assert.match(r.stdout, /^files: 2 passed, 3 failed$/m);
    for (const f of ['wrong', 'stuck', 'broken']) assert.match(r.stdout, new RegExp(`^failed: tests/${f}\\.test\\.js$`, 'm'));
    assert.match(r.stdout, /two and two is five/); assert.match(r.stdout, /^FAIL +\d+s tests\/stuck\.test\.js \(TIMEOUT after 4s\)$/m);
    p.done();
});

test('one lane needs no copies; copies are refused outside the throwaway database', () => {
    const p = project({ a: says('a') });
    const one = p.run('30');
    assert.equal(one.status, 0, one.stdout); assert.doesNotMatch(one.stdout, /lanes:/); assert.equal(fs.existsSync(path.join(p.dir, 'sql.log')), false);
    const r = spawnSync('bash', [script, 'list.txt', '30', '2'], { cwd: p.dir, encoding: 'utf8', env: { ...ENV, CF_CI_SCRATCH_DB: '' } });
    assert.equal(r.status, 2); assert.match(r.stdout, /throwaway database only/);
    p.done();
});
