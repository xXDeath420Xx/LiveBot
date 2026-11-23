// utils/rate-limiter.js keeps a module-level cleanup interval. It must not hold a process open on its own: a test file
// that imported it (directly or through core/anti-nuke-manager.js) never exited under plain `node --test` (a run hung
// 47 minutes on 2026-11-22). The interval is unref'd; this proves a process that only imports the module exits.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('importing utils/rate-limiter.js does not keep the process alive', () => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./utils/rate-limiter.js'); console.log('loaded');"], {
        cwd: root, encoding: 'utf8', timeout: 20000, env: { ...process.env, NODE_TEST_CONTEXT: 'child' },
    });
    assert.equal(r.error, undefined, `did not exit within 20 s: ${r.error?.message}`);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /loaded/);
});

test('the cleanup interval is unref\'d in the source', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(path.join(root, 'utils/rate-limiter.js'), 'utf8');
    assert.match(src, /const cleanupInterval = setInterval\(cleanupBuckets, DEFAULT_CONFIG\.cleanupInterval\);\s*cleanupInterval\.unref\?\.\(\);/);
});
