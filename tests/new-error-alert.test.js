// New error signatures (jobs/new-error-alert.js): brand new errors, anything new right after a deploy, flood control.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDetector, latestDeploy, readProdTags, emit, TAG, MAX_LINES, WINDOW_MS } from '../jobs/new-error-alert.js';
import { signatureOf, _test as digest } from '../jobs/health-digest.js';

const H = 3600_000;

test('latestDeploy reads the UTC time from prod-* tag names, suffixes allowed', () => {
    const d = latestDeploy(['prod-20261121-052230-node22', 'prod-20261122-070511', 'v1.0', 'prod-20261122-055947-rollback', 'prod-bad']);
    assert.deepEqual(d, { at: Date.UTC(2026, 10, 22, 7, 5, 11), tag: 'prod-20261122-070511' });
    assert.equal(latestDeploy([]), null);
});

test('readProdTags reads loose and packed tags without git', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-tags-'));
    fs.mkdirSync(path.join(dir, '.git', 'refs', 'tags'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.git', 'refs', 'tags', 'prod-20261122-070511'), 'abc\n');
    fs.writeFileSync(path.join(dir, '.git', 'packed-refs'), '# pack-refs\nabc refs/tags/prod-20261101-000000\ndef refs/tags/other\n');
    assert.deepEqual(readProdTags(dir).sort(), ['prod-20261101-000000', 'prod-20261122-070511']);
    fs.rmSync(dir, { recursive: true, force: true });
});

test('a brand new error signature is reported once; known ones and warnings (away from a deploy) are not', () => {
    const known = new Set([`error\t${signatureOf('Old failure 12345')}`]);
    const det = createDetector({ known, now: () => 10 * H, deploy: () => ({ at: 0, tag: 'prod-x' }) });
    assert.equal(det.check('error', 'Old failure 99999'), null, 'same signature as a known one');
    const hit = det.check('error', '[Kick] chat send failed for 123456789: 401');
    assert.equal(hit.length, 1);
    assert.equal(hit[0].signature, signatureOf('[Kick] chat send failed for 123456789: 401'));
    assert.equal(hit[0].reason, 'brand new error');
    assert.equal(det.check('error', '[Kick] chat send failed for 987654321: 401'), null, 'once per signature');
    assert.equal(det.check('warn', 'a brand new warning'), null, 'warnings only right after a deploy');
    assert.equal(det.check('info', 'whatever'), null);
});

test('within 2 h after a deploy, new warnings count too, with the deploy named', () => {
    const at = Date.UTC(2026, 10, 22, 7, 5, 11);
    let now = at + 30 * 60_000;
    const det = createDetector({ deploy: () => ({ at, tag: 'prod-20261122-070511' }), now: () => now });
    const hit = det.check('warn', '[Thing] new warning after deploy');
    assert.equal(hit[0].deployTag, 'prod-20261122-070511');
    assert.match(hit[0].reason, /first seen 30 min after deploy prod-20261122-070511/);
    now = at + 2 * H + 60_000;
    assert.equal(det.check('warn', '[Thing] another new warning'), null, 'outside the window');
    assert.equal(det.check('error', '[Thing] another new error')[0].reason, 'brand new error');
});

test('a flood is a few lines and one summary, never one line per signature', () => {
    let now = 1_000_000;
    const det = createDetector({ now: () => now });
    const out = [];
    for (let i = 0; i < 50; i++) out.push(...(det.check('error', `[Flood] distinct failure kind ${'abcdefghijklmnopqrstuvwxyz'[i % 26]}${'xyz'[i % 3]}${i % 7}`) || []));
    assert.equal(out.filter(o => o.kind === 'new').length, MAX_LINES);
    assert.equal(det.flush(), null, 'window still open');
    now += WINDOW_MS + 1;
    const summary = det.flush();
    assert.equal(summary.kind, 'suppressed');
    assert.equal(summary.count + MAX_LINES, new Set(Array.from({ length: 50 }, (_, i) => signatureOf(`[Flood] distinct failure kind ${'abcdefghijklmnopqrstuvwxyz'[i % 26]}${'xyz'[i % 3]}${i % 7}`))).size);
    assert.equal(det.flush(), null);
});

test('its own lines are never new signatures, and the digest does not count them', () => {
    const det = createDetector({ now: () => 5 });
    assert.equal(det.check('warn', `${TAG} something [x] boom`), null);
    digest.counts.clear();
    digest.record('warn', `${TAG} something new`);
    assert.equal(digest.counts.size, 0);
    digest.record('warn', 'an ordinary warning');
    assert.equal(digest.counts.size, 1);
    digest.counts.clear();
});

test('the logged line is "[NewError] <signature> <message>"', () => {
    const lines = [];
    const log = { warn: (m, meta) => lines.push([m, meta]) };
    emit({ kind: 'new', level: 'error', signature: 'Boom for X', message: 'Boom for someone', reason: 'brand new error', deployTag: null }, log);
    emit({ kind: 'suppressed', count: 7, sample: 'first sig' }, log);
    assert.equal(lines[0][0], '[NewError] Boom for X Boom for someone');
    assert.equal(lines[0][1].new_error_level, 'error');
    assert.match(lines[1][0], /^\[NewError\] 7 more new signature\(s\) suppressed/);
});
