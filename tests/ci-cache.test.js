// scripts/ci/ci-cache.mjs (2026-11-22): keys, and a save/restore round trip against a fake actions cache server that
// speaks the same v1 API as the runner's (lookup, reserve, PATCH chunks, commit, download).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isoWeek, fileKey, cacheVersion } from '../scripts/ci/ci-cache.mjs';

const run = promisify(execFile);
const script = new URL('../scripts/ci/ci-cache.mjs', import.meta.url).pathname;

test('keys: ISO week + content hash; the version depends on the path set only', () => {
    assert.equal(isoWeek(new Date('2026-11-22T12:00:00Z')), '2026w47');
    assert.equal(isoWeek(new Date('2027-01-01T00:00:00Z')), '2026w53');
    const read = (f) => Buffer.from(f === 'a' ? 'one' : 'two');
    const k1 = fileKey(['a', 'b'], { now: new Date('2026-11-22T00:00:00Z'), read });
    assert.match(k1, /^2026w47-[0-9a-f]{16}$/);
    assert.equal(k1, fileKey(['b', 'a'], { now: new Date('2026-11-22T00:00:00Z'), read }));
    assert.notEqual(k1, fileKey(['a'], { now: new Date('2026-11-22T00:00:00Z'), read }));
    assert.equal(cacheVersion(['/x', '/y']), cacheVersion(['/y', '/x']));
    assert.notEqual(cacheVersion(['/x']), cacheVersion(['/x', '/y']));
});

function fakeServer() {
    const entries = [];   // { id, key, version, chunks: [], size, done }
    const srv = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        const body = [];
        req.on('data', (d) => body.push(d));
        req.on('end', () => {
            const buf = Buffer.concat(body);
            const p = u.pathname.replace(/^\/_apis\/artifactcache\//, '');
            if (req.headers.authorization !== 'Bearer tok') { res.writeHead(401); return res.end(); }
            if (req.method === 'GET' && p === 'cache') {
                const keys = u.searchParams.get('keys').split(','), v = u.searchParams.get('version');
                for (const k of keys) {
                    const e = entries.filter((x) => x.done && x.version === v && (x.key === k || x.key.startsWith(k))).at(-1);
                    if (e) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ cacheKey: e.key, archiveLocation: `http://127.0.0.1:${srv.address().port}/_apis/artifactcache/artifacts/${e.id}` })); }
                }
                res.writeHead(204); return res.end();
            }
            if (req.method === 'POST' && p === 'caches') {
                const j = JSON.parse(buf);
                if (entries.some((e) => e.key === j.key && e.version === j.version)) { res.writeHead(400); return res.end(); }
                const e = { id: entries.length + 1, key: j.key, version: j.version, chunks: [], done: false };
                entries.push(e);
                res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ cacheId: e.id }));
            }
            const m = p.match(/^caches\/(\d+)$/);
            if (m && req.method === 'PATCH') { entries[m[1] - 1].chunks.push(buf); res.writeHead(200); return res.end(); }
            if (m && req.method === 'POST') { const e = entries[m[1] - 1]; e.done = Buffer.concat(e.chunks).length === JSON.parse(buf).size; res.writeHead(e.done ? 200 : 400); return res.end(); }
            const a = p.match(/^artifacts\/(\d+)$/);
            if (a && req.method === 'GET') { res.writeHead(200); return res.end(Buffer.concat(entries[a[1] - 1].chunks)); }
            res.writeHead(404); res.end();
        });
    });
    return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, entries })));
}

test('save then restore round trip; an exact hit is not saved again; no server = no failure', async () => {
    const { srv, entries } = await fakeServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-cache-'));
    try {
        fs.mkdirSync(`${dir}/data/sub`, { recursive: true });
        fs.writeFileSync(`${dir}/data/sub/f.txt`, 'cached content');
        const env = { ...process.env, ACTIONS_CACHE_URL: `http://127.0.0.1:${srv.address().port}/`, ACTIONS_RUNTIME_TOKEN: 'tok', CI_CACHE_STATE_FILE: `${dir}/state` };
        let r = await run('node', [script, 'restore', 'db-deps', 'k1', `${dir}/data`, `${dir}/missing`], { env });
        assert.match(r.stdout, /miss for db-deps-k1/);
        r = await run('node', [script, 'save', 'db-deps', 'k1', `${dir}/data`, `${dir}/missing`], { env });
        assert.match(r.stdout, /saved db-deps-k1/);
        assert.equal(entries.length, 1);
        fs.rmSync(`${dir}/data`, { recursive: true });
        r = await run('node', [script, 'restore', 'db-deps', 'k1', `${dir}/data`, `${dir}/missing`], { env });
        assert.match(r.stdout, /hit: restored db-deps-k1/);
        assert.equal(fs.readFileSync(`${dir}/data/sub/f.txt`, 'utf8'), 'cached content');
        r = await run('node', [script, 'save', 'db-deps', 'k1', `${dir}/data`, `${dir}/missing`], { env });
        assert.match(r.stdout, /restored exactly; not saved again/);
        // a new key falls back to the newest db-deps-* entry
        r = await run('node', [script, 'restore', 'db-deps', 'k2', `${dir}/data`, `${dir}/missing`], { env });
        assert.match(r.stdout, /partial: restored db-deps-k1/);
        // no cache server: still exit 0
        r = await run('node', [script, 'restore', 'db-deps', 'k1', `${dir}/data`], { env: { ...process.env, ACTIONS_CACHE_URL: '' } });
        assert.match(r.stdout, /no ACTIONS_CACHE_URL/);
        r = await run('node', [script, 'restore', 'db-deps', 'k1', `${dir}/data`], { env: { ...env, ACTIONS_CACHE_URL: 'http://127.0.0.1:9/' } });
        assert.match(r.stdout, /restore skipped/);
    } finally {
        srv.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
