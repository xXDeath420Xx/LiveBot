// Every test file is in a CI list, so CI runs it (24 were in none until 2026-12-16), and every listed file exists.
// A file that ran no tests fails the run (scripts/ci/tap-empty-files.mjs, scripts/ci/run-test-files.sh).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emptyFiles } from '../scripts/ci/tap-empty-files.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LISTS = ['tests/ci-list.txt', 'tests/ci-db-list.txt', 'tests/ci-db-quarantine.txt'];
const listed = (list) => fs.readFileSync(path.join(ROOT, list), 'utf8').split(/\r?\n/)
    .map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);

function testFiles(dir) {
    const out = [];
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${e.name}`;
        if (e.isDirectory()) { if (e.name !== 'fixtures' && e.name !== 'node_modules') out.push(...testFiles(rel)); }
        else if (/\.test\.m?js$/.test(e.name)) out.push(rel);
    }
    return out;
}

test('every test file is in tests/ci-list.txt, tests/ci-db-list.txt or tests/ci-db-quarantine.txt', () => {
    const inLists = new Set(LISTS.flatMap(listed));
    const missing = testFiles('tests').filter((f) => !inLists.has(f));
    assert.deepEqual(missing, [], 'add these to tests/ci-list.txt if they pass with no database, else tests/ci-db-list.txt');
});

test('every file named in a CI list exists', () => {
    const gone = LISTS.flatMap((l) => listed(l).map((f) => [l, f])).filter(([, f]) => !fs.existsSync(path.join(ROOT, f)));
    assert.deepEqual(gone, []);
});

test('tap-empty-files: a file listed under its own path ran no tests; named tests and summaries are fine', () => {
    const tap = [
        'TAP version 13',
        '# Subtest: a real test',
        'ok 1 - a real test',
        'not ok 2 - tests/crashed-on-import.test.js',
        'ok 3 - tests/swallowed-crash.test.js',
        '    ok 1 - tests/nested-name.test.js',
        'ok 4 - mentions tests/x.test.js in its name',
        '# tests 4',
    ].join('\n');
    assert.deepEqual(emptyFiles(tap), ['tests/crashed-on-import.test.js', 'tests/swallowed-crash.test.js']);
    assert.deepEqual(emptyFiles('ok 1 - fine\n# pass 1\n'), []);
});
