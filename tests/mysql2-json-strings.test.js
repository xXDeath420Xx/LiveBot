/*
 * mysql2 >= 3.23 parses MariaDB JSON columns into objects; CertiFried's code JSON.parses them itself (the 2026-10-06
 * outage: every custom bot token failed). Every runtime pool and connection therefore sets jsonStrings: true, and the
 * installed mysql2 is past the advisories (GHSA-3f6p-5ww8-9rcr < 3.22.0, GHSA-rgwj-5xj2-c3m3 <= 3.23.0). DB-free.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const RUNTIME = ['utils/db.js', 'utils/db.cjs', 'core/music-metrics.cjs', 'jobs/restore-drill.js', 'utils/bot-resolver.js'];

test('every runtime pool or connection keeps JSON columns as strings', () => {
    for (const f of RUNTIME) {
        const src = fs.readFileSync(path.join(root, f), 'utf8');
        const opens = (src.match(/mysql\.create(Pool|Connection)\(/g) || []).length;
        assert.ok(opens >= 1, `${f} opens a connection`);
        assert.equal((src.match(/jsonStrings: true/g) || []).length, opens, `${f}: jsonStrings on each`);
    }
});

test('mysql2 is pinned at a fixed version in the main package and the dashboard', () => {
    const fixed = (v) => { const [a, b, c] = v.replace(/^[~^]/, '').split('.').map(Number); return a > 3 || (a === 3 && (b > 23 || (b === 23 && c > 0))); };
    for (const dir of ['.', 'dashboard']) {
        const pkg = JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8'));
        assert.ok(/^\d+\.\d+\.\d+$/.test(pkg.dependencies.mysql2), `${dir}: exact pin`);
        assert.ok(fixed(pkg.dependencies.mysql2), `${dir}: past the advisories`);
    }
    const installed = require('mysql2/package.json').version;
    assert.ok(fixed(installed), `installed ${installed}`);
});
