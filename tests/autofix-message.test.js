import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRunMessage } from '../core/autofix/message.js';
import { sensitivePath } from '../core/autofix/paths.js';

const fix = (id, o = {}) => ({ id, status: 'proposed', signature: `sig ${id}`, summary: `fix ${id}`, cause: `cause ${id}`, diffstat: ' core/x.js | 2 +-\n 1 file changed', ...o });
const none = (id) => ({ id, status: 'no_fix', signature: `sig ${id}`, summary: 'just noise', cause: 'noise', diffstat: '' });

test('null when every item is no_fix and nothing was rejected', () => {
    assert.equal(buildRunMessage({ items: [none(1), none(2)], rejected: [], days: ['2026-11-26'] }), null);
    assert.equal(buildRunMessage({ items: [], rejected: [], days: ['2026-11-26'] }), null);
});

test('rejected items alone still produce a message, with no buttons', () => {
    const m = buildRunMessage({ items: [none(1)], rejected: [{ reason: 'bad sha' }], days: ['2026-11-26'] });
    assert.ok(m.content.includes('Dropped 1: bad sha'));
    assert.deepEqual(m.components, []);
    assert.deepEqual(m.fixIds, []);
});

test('3 fixes give 3 action rows with exact custom ids', () => {
    const m = buildRunMessage({ items: [fix(11), fix(12), fix(13)], rejected: [], days: ['2026-11-25', '2026-11-26'] });
    assert.deepEqual(m.fixIds, [11, 12, 13]);
    assert.equal(m.components.length, 3);
    for (const [i, id] of [11, 12, 13].entries()) {
        const [ship, skip] = m.components[i].components;
        assert.equal(m.components[i].type, 1);
        assert.deepEqual(ship, { type: 2, style: 3, label: `Ship #${id}`, custom_id: `autofix:ship:${id}` });
        assert.deepEqual(skip, { type: 2, style: 2, label: `Skip #${id}`, custom_id: `autofix:skip:${id}` });
    }
});

test('header and per-item lines', () => {
    const m = buildRunMessage({
        items: [fix(5), none(6), { id: 7, status: 'needs_owner', signature: 'Login failed for X', summary: 'needs a key', cause: 'The OAuth app was removed.', diffstat: '' }],
        rejected: [], days: ['2026-11-25', '2026-11-26'],
    });
    const lines = m.content.split('\n');
    assert.equal(lines[0], '**Auto-fix, 2026-11-25, 2026-11-26 (UTC)**');
    assert.equal(lines[1], 'Fix ready #5 `sig 5`: fix 5');
    assert.equal(lines[2], 'No code fix `sig 6`: just noise Cause: noise');
    assert.equal(lines[3], 'Needs you `Login failed for X`: needs a key Cause: The OAuth app was removed.');
    assert.ok(m.content.includes('#5 cause: cause 5'));
    assert.ok(m.content.includes('1 file changed'));
    assert.deepEqual(m.fixIds, [5]); // needs_owner gets no buttons
});

test('content never exceeds 2000 characters for long summaries', () => {
    const long = 'word '.repeat(500);
    const items = [1, 2, 3].map((id) => fix(id, { summary: long, cause: long, diffstat: ` ${long}` }));
    items.push(none(4), { id: 5, status: 'needs_owner', summary: long, cause: long, diffstat: '' });
    const m = buildRunMessage({ items, rejected: Array.from({ length: 5 }, () => ({ reason: long })), days: ['2026-11-25', '2026-11-26', '2026-11-27'] });
    assert.ok(m.content.length <= 2000, `got ${m.content.length}`);
    assert.equal(m.components.length, 3);
});

test('signature tag: first 60 characters, one line, no backticks; none when there is no signature', () => {
    const sig = `Failed \`x\` for X\n  in   N ms ${'y'.repeat(100)}`;
    const m = buildRunMessage({ items: [fix(1, { signature: sig }), { ...none(2), status: 'needs_owner', signature: '' }], rejected: [], days: ['2026-11-26'] });
    const [, l1, l2] = m.content.split('\n');
    const t = l1.match(/^Fix ready #1 `([^`]*)`: fix 1$/);
    assert.ok(t, l1);
    assert.equal(t[1].length, 60);
    assert.ok(t[1].startsWith("Failed 'x' for X in N ms y"), t[1]);
    assert.ok(t[1].endsWith('…'));
    assert.equal(l2, 'Needs you: just noise Cause: noise');
});

test('long causes on no_fix / needs_owner lines are clipped and the message still fits', () => {
    const long = 'because '.repeat(400);
    const items = [1, 2, 3, 4, 5].map((id) => ({ ...none(id), status: id % 2 ? 'needs_owner' : 'no_fix', signature: 's'.repeat(200), cause: long }));
    const m = buildRunMessage({ items, rejected: [], days: ['2026-11-26'] });
    assert.ok(m.content.length <= 2000, `got ${m.content.length}`);
    for (const l of m.content.split('\n').slice(1)) {
        assert.match(l, /^(Needs you|No code fix) `s{59}…`: just noise Cause: (because ?)+[a-z]*…$/, l);
    }
});

test('diffstat cannot break out of its code fence', () => {
    const m = buildRunMessage({ items: [fix(1, { diffstat: 'a ``` @everyone' })], rejected: [], days: ['2026-11-26'] });
    assert.equal(m.content.split('```').length, 3);
});

test('sensitivePath: guarded prefixes and files', () => {
    for (const p of ['.env', '.env.local', 'sub/.env.production', 'migrations/512_x.js', 'scripts/deploy.sh', 'scripts/deploy/x.sh',
        'scripts/autofix/propose.mjs', '.github/workflows/a.yml', '.forgejo/x.yml', 'ops/setup.sh', 'package.json', 'package-lock.json',
        './package.json', 'web/package.json', 'core/autofix/paths.js', 'core/autofix/apply.js', 'handlers/autofix-buttons.js']) {
        assert.equal(sensitivePath(p), true, p);
    }
});

test('sensitivePath: the secret gates and the public-mirror filter', () => {
    for (const p of ['.publishignore', '.gitleaks.toml', 'sub/.gitleaks.toml', 'scripts/publish/secret-scan.mjs',
        'scripts/publish/secret-scan-allowlist.txt', 'scripts/internal-git/scan-check.sh', 'scripts/internal-git/scan-baseline.txt']) {
        assert.equal(sensitivePath(p), true, p);
    }
    for (const p of ['scripts/publisher.mjs', 'docs/gitleaks.md', 'core/publishignore.js']) assert.equal(sensitivePath(p), false, p);
});

test('sensitivePath: ordinary code is fine', () => {
    for (const p of ['core/x.js', 'jobs/health-digest.js', 'tests/x.test.js', 'scripts/other.mjs', 'docs/ops-notes.md', 'envelope.js', 'utils/migrations-helper.js', 'core/autofixes.js', 'handlers/other.js']) {
        assert.equal(sensitivePath(p), false, p);
    }
});
