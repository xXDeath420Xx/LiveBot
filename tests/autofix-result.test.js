import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseResult } from '../core/autofix/result.js';

const CANDS = [
    { day: '2026-11-26', level: 'error', signature: 'sig a', count: 10, prev: 0, sample: '' },
    { day: '2026-11-26', level: 'warn', signature: 'sig b', count: 8, prev: 0, sample: '' },
    { day: '2026-11-26', level: 'warn', signature: 'sig c', count: 7, prev: 0, sample: '' },
    { day: '2026-11-26', level: 'warn', signature: 'sig d', count: 6, prev: 0, sample: '' },
    { day: '2026-11-26', level: 'warn', signature: 'sig e', count: 5, prev: 0, sample: '' },
];
/** Each branch gets its own sha, so fixtures with distinct branches are distinct fixes. */
const shaOf = (branch) => createHash('sha1').update(branch).digest('hex');
const fix = (sig, o = {}) => ({
    signature: sig, level: 'error', verdict: 'fix', cause: 'c', summary: 's',
    branch: 'autofix-20261127-1', sha: shaOf(o.branch ?? 'autofix-20261127-1'), files: ['core/x.js'], tests: ['tests/x.test.js'], ...o,
});
const run = (items) => parseResult(JSON.stringify({ items }), CANDS);

test('valid fix passes through', () => {
    const r = run([fix('sig a')]);
    assert.equal(r.ok, true);
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].branch, 'autofix-20261127-1');
    assert.deepEqual(r.rejected, []);
});

test('no_fix and needs_owner need no branch/sha/tests', () => {
    const r = run([
        { signature: 'sig a', level: 'error', verdict: 'no_fix', cause: 'noise', summary: 'nothing to do' },
        { signature: 'sig b', level: 'warn', verdict: 'needs_owner', cause: 'config', summary: 'needs a key' },
    ]);
    assert.equal(r.items.length, 2);
    assert.equal(r.items[0].branch, undefined);
});

test('level comes from the candidate, not from Claude', () => {
    const r = run([{ signature: 'sig a', level: 'warn', verdict: 'no_fix', cause: 'c', summary: 's' }]);
    assert.equal(r.items[0].level, 'error');
});

test('not json: ok false with a reason', () => {
    const r = parseResult('not json', CANDS);
    assert.equal(r.ok, false);
    assert.deepEqual(r.items, []);
    assert.match(r.error, /json/i);
});

test('wrong shape: ok false', () => {
    assert.equal(parseResult('{"foo":1}', CANDS).ok, false);
    assert.equal(parseResult('', CANDS).ok, false);
    assert.equal(parseResult(undefined, CANDS).ok, false);
});

test('accepts a fenced block, a bare array, and the claude --output-format json envelope', () => {
    const body = JSON.stringify({ items: [fix('sig a')] });
    assert.equal(parseResult('```json\n' + body + '\n```', CANDS).items.length, 1);
    assert.equal(parseResult(JSON.stringify([fix('sig a')]), CANDS).items.length, 1);
    assert.equal(parseResult(JSON.stringify({ type: 'result', result: body }), CANDS).items.length, 1);
    assert.equal(parseResult(JSON.stringify({ type: 'result', result: 'x', structured_output: { items: [fix('sig a')] } }), CANDS).items.length, 1);
});

test('unknown signature is rejected', () => {
    const r = run([fix('sig a'), fix('invented', { branch: 'autofix-20261127-2' })]);
    assert.equal(r.items.length, 1);
    assert.equal(r.rejected.length, 1);
    assert.equal(r.rejected[0].signature, 'invented');
    assert.match(r.rejected[0].reason, /candidate/);
});

test('same signature twice: second is rejected', () => {
    const r = run([fix('sig a'), fix('sig a', { branch: 'autofix-20261127-2' })]);
    assert.equal(r.items.length, 1);
    assert.match(r.rejected[0].reason, /duplicate/);
});

test('two fixes with the same branch or the same sha: the second is rejected as a duplicate fix', () => {
    const sameBranch = run([fix('sig a'), fix('sig b', { sha: shaOf('other') })]);
    assert.equal(sameBranch.items.length, 1);
    assert.deepEqual(sameBranch.rejected, [{ signature: 'sig b', reason: 'duplicate fix' }]);
    const sameSha = run([fix('sig a'), fix('sig b', { branch: 'autofix-20261127-2', sha: shaOf('autofix-20261127-1') })]);
    assert.equal(sameSha.items.length, 1);
    assert.deepEqual(sameSha.rejected, [{ signature: 'sig b', reason: 'duplicate fix' }]);
    // a rejected duplicate does not use up a fix slot, and non-fix items never collide
    const r = run([
        fix('sig a'), fix('sig b'),
        { signature: 'sig c', level: 'warn', verdict: 'no_fix', cause: 'c', summary: 's' },
        fix('sig d', { branch: 'autofix-20261127-2' }), fix('sig e', { branch: 'autofix-20261127-3' }),
    ]);
    assert.deepEqual(r.items.map((i) => i.signature), ['sig a', 'sig c', 'sig d', 'sig e']);
    assert.deepEqual(r.rejected, [{ signature: 'sig b', reason: 'duplicate fix' }]);
});

test('4th fix is rejected as too many fixes', () => {
    const r = run([
        fix('sig a', { branch: 'autofix-20261127-1' }), fix('sig b', { branch: 'autofix-20261127-2' }),
        fix('sig c', { branch: 'autofix-20261127-3' }), fix('sig d', { branch: 'autofix-20261127-4' }),
    ]);
    assert.equal(r.items.length, 3);
    assert.deepEqual(r.rejected, [{ signature: 'sig d', reason: 'too many fixes' }]);
});

test('non-fix items do not count toward the 3-fix cap', () => {
    const r = run([
        { signature: 'sig e', level: 'warn', verdict: 'no_fix', cause: 'c', summary: 's' },
        fix('sig a', { branch: 'autofix-20261127-1' }), fix('sig b', { branch: 'autofix-20261127-2' }), fix('sig c', { branch: 'autofix-20261127-3' }),
    ]);
    assert.equal(r.items.length, 4);
    assert.deepEqual(r.rejected, []);
});

test('bad tests are rejected: shell command, traversal, wrong dir, empty, not an array', () => {
    const bad = [["node -e 'x'"], ['tests/../x.test.js'], ['core/x.test.js'], ['tests/x.js'], ['tests/x.test.js; rm -rf /'], [], 'tests/x.test.js', ['/tests/x.test.js'], [5]];
    for (const tests of bad) {
        const r = run([fix('sig a', { tests })]);
        assert.equal(r.items.length, 0, JSON.stringify(tests));
        assert.equal(r.rejected.length, 1, JSON.stringify(tests));
        assert.match(r.rejected[0].reason, /tests/);
    }
});

test('good tests accepted: .test.js and .test.mjs in subfolders', () => {
    const r = run([fix('sig a', { tests: ['tests/a.test.js', 'tests/kick/b.test.mjs'] })]);
    assert.equal(r.items.length, 1);
});

test('bad branch is rejected', () => {
    for (const branch of ['main', 'autofix-2026-1', 'autofix-20261127-x', 'autofix-20261127-1; x', '', undefined]) {
        const r = run([fix('sig a', { branch })]);
        assert.equal(r.items.length, 0, String(branch));
        assert.match(r.rejected[0].reason, /branch/);
    }
});

test('bad sha is rejected: short, uppercase, non-hex, wrong length', () => {
    for (const sha of ['abc123', 'A'.repeat(40), 'g'.repeat(40), 'a'.repeat(41), undefined]) {
        const r = run([fix('sig a', { sha })]);
        assert.equal(r.items.length, 0, String(sha));
        assert.match(r.rejected[0].reason, /sha/);
    }
});

test('bad files are rejected: empty, absolute, traversal, option-like, .git, spaces, not an array', () => {
    const bad = [[], ['/etc/passwd'], ['../x.js'], ['core/../../x.js'], ['-rf'], ['.git/config'], ['a b.js'], 'core/x.js'];
    for (const files of bad) {
        const r = run([fix('sig a', { files })]);
        assert.equal(r.items.length, 0, JSON.stringify(files));
        assert.match(r.rejected[0].reason, /files/);
    }
});

test('bad verdict is rejected', () => {
    const r = run([{ signature: 'sig a', level: 'error', verdict: 'ship_it', cause: 'c', summary: 's' }]);
    assert.equal(r.items.length, 0);
    assert.match(r.rejected[0].reason, /verdict/);
});

test('cause and summary are trimmed and cut to 600 chars; missing ones are rejected', () => {
    const r = run([fix('sig a', { cause: '  ' + 'x'.repeat(900) + '  ', summary: 'y'.repeat(601) })]);
    assert.equal(r.items[0].cause.length, 600);
    assert.equal(r.items[0].summary.length, 600);
    const bad = run([fix('sig a', { cause: '' })]);
    assert.equal(bad.items.length, 0);
    assert.match(bad.rejected[0].reason, /cause/);
});

test('a non-object entry is rejected without throwing', () => {
    const r = run([null, 'x', 5, fix('sig a')]);
    assert.equal(r.ok, true);
    assert.equal(r.items.length, 1);
    assert.equal(r.rejected.length, 3);
});

test('fix item output carries only the documented fields', () => {
    const r = run([fix('sig a', { evil: 'x' })]);
    assert.deepEqual(Object.keys(r.items[0]).sort(), ['branch', 'cause', 'files', 'level', 'sha', 'signature', 'summary', 'tests', 'verdict']);
});

test('branch is capped so it fits VARCHAR(64): 1 to 6 digits after the date', () => {
    assert.equal(run([fix('sig a', { branch: 'autofix-20261127-123456' })]).items.length, 1);
    for (const branch of ['autofix-20261127-' + '1'.repeat(5000), 'autofix-20261127-1234567']) {
        const r = run([fix('sig a', { branch })]);
        assert.equal(r.items.length, 0);
        assert.match(r.rejected[0].reason, /branch/);
    }
});

test('tests list is capped at 10 entries and each path at 200 chars', () => {
    const many = (n) => Array.from({ length: n }, (_, i) => `tests/t${i}.test.js`);
    assert.equal(run([fix('sig a', { tests: many(10) })]).items.length, 1);
    assert.match(run([fix('sig a', { tests: many(11) })]).rejected[0].reason, /tests/);
    assert.match(run([fix('sig a', { tests: many(5000) })]).rejected[0].reason, /tests/);
    const longOk = 'tests/' + 'a'.repeat(200 - 'tests/.test.js'.length) + '.test.js';
    assert.equal(longOk.length, 200);
    assert.equal(run([fix('sig a', { tests: [longOk] })]).items.length, 1);
    assert.match(run([fix('sig a', { tests: [longOk + 'x'.repeat(0) + '/' + 'b'.repeat(5) + '.test.js'] })]).rejected[0].reason, /tests/);
});

test('files list is capped at 20 entries and each path at 200 chars', () => {
    const many = (n) => Array.from({ length: n }, (_, i) => `core/f${i}.js`);
    assert.equal(run([fix('sig a', { files: many(20) })]).items.length, 1);
    assert.match(run([fix('sig a', { files: many(21) })]).rejected[0].reason, /files/);
    assert.match(run([fix('sig a', { files: ['a'.repeat(100_000)] })]).rejected[0].reason, /files/);
    assert.equal(run([fix('sig a', { files: ['a'.repeat(200)] })]).items.length, 1);
    assert.match(run([fix('sig a', { files: ['a'.repeat(201)] })]).rejected[0].reason, /files/);
});

test('duplicate files and tests are dropped, order kept', () => {
    const r = run([fix('sig a', { files: ['core/a.js', 'core/b.js', 'core/a.js'], tests: ['tests/x.test.js', 'tests/x.test.js'] })]);
    assert.deepEqual(r.items[0].files, ['core/a.js', 'core/b.js']);
    assert.deepEqual(r.items[0].tests, ['tests/x.test.js']);
});

test('result.schema.json mirrors the caps', async () => {
    const { readFileSync } = await import('node:fs');
    const s = JSON.parse(readFileSync(new URL('../scripts/autofix/result.schema.json', import.meta.url), 'utf8'));
    const p = s.properties.items.items.properties;
    assert.equal(p.files.maxItems, 20);
    assert.equal(p.tests.maxItems, 10);
    assert.equal(p.files.items.maxLength, 200);
    assert.equal(p.tests.items.maxLength, 200);
    assert.equal(p.files.uniqueItems, true);
    assert.equal(p.tests.uniqueItems, true);
    assert.ok(new RegExp(p.branch.pattern).test('autofix-20261127-123456'));
    assert.ok(!new RegExp(p.branch.pattern).test('autofix-20261127-1234567'));
});
