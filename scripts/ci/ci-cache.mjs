#!/usr/bin/env node
/*
 * scripts/ci/ci-cache.mjs: a dependency cache for the Forgejo CI jobs without a third-party action (2026-11-22).
 *
 * The runner (box-docker) has its actions cache server on (runner config `cache.enabled: true`) and gives every job
 * ACTIONS_CACHE_URL + ACTIONS_RUNTIME_TOKEN. This talks to that server directly (the GitHub Actions cache v1 REST API
 * that act / forgejo-runner serve), so no `uses:` action has to be fetched from the internet.
 *
 *   node scripts/ci/ci-cache.mjs key [FILE...]            print a key: <ISO week>-<sha256 of FILEs, 16 hex>
 *   node scripts/ci/ci-cache.mjs restore NAME KEY PATH... restore the newest entry NAME-KEY (or, failing that, the newest
 *                                                         NAME-* entry) into / ; writes "hit" / "partial" / "miss" to
 *                                                         $CI_CACHE_STATE_FILE when set
 *   node scripts/ci/ci-cache.mjs save NAME KEY PATH...    tar + gzip the PATHs (absolute; missing ones skipped) and
 *                                                         upload them as NAME-KEY, unless that exact key was restored
 *
 * Best effort by design: any error (no cache server, a broken entry, a full disk) is printed as "ci-cache: ..." and the
 * command still exits 0, so a cache problem can slow a job down but never fail it. Nothing secret is cached: apt
 * packages and lists, the MariaDB repository key, puppeteer's Chrome build and the npm download cache.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const VERSION_SALT = 'cf-ci-cache-1';
const CHUNK = 32 * 1024 * 1024;
const say = (m) => console.log(`ci-cache: ${m}`);

export function isoWeek(d = new Date()) {
    const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const day = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - day);
    const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    return `${t.getUTCFullYear()}w${String(Math.ceil(((t - y0) / 86400000 + 1) / 7)).padStart(2, '0')}`;
}

export function fileKey(files, { now = new Date(), read = (f) => fs.readFileSync(f) } = {}) {
    const h = crypto.createHash('sha256');
    for (const f of [...files].sort()) {
        h.update(f).update('\0');
        try { h.update(read(f)); } catch { h.update('missing'); }
        h.update('\0');
    }
    return `${isoWeek(now)}-${h.digest('hex').slice(0, 16)}`;
}

/** The cache "version": the set of paths (the same key over different paths must not collide). */
export function cacheVersion(paths) {
    return crypto.createHash('sha256').update([...paths].sort().join('|') + '|' + VERSION_SALT).digest('hex');
}

function api(env = process.env) {
    const base = env.ACTIONS_CACHE_URL;
    if (!base) return null;
    const url = (p) => `${base.replace(/\/?$/, '/')}_apis/artifactcache/${p}`;
    const headers = { Accept: 'application/json;api-version=6.0-preview.1' };
    if (env.ACTIONS_RUNTIME_TOKEN) headers.Authorization = `Bearer ${env.ACTIONS_RUNTIME_TOKEN}`;
    return { url, headers };
}

async function lookup(a, keys, version) {
    const r = await fetch(a.url(`cache?keys=${encodeURIComponent(keys.join(','))}&version=${version}`), { headers: a.headers, signal: AbortSignal.timeout(30_000) });
    if (r.status === 204 || r.status === 404) return null;
    if (!r.ok) throw new Error(`lookup HTTP ${r.status}`);
    const j = await r.json();
    return j?.archiveLocation ? j : null;
}

function rel(paths) { return paths.map((p) => path.resolve(p)).filter((p) => fs.existsSync(p)).map((p) => p.replace(/^\/+/, '')); }

async function restore(name, key, paths, env = process.env) {
    const state = (s) => { if (env.CI_CACHE_STATE_FILE) fs.writeFileSync(env.CI_CACHE_STATE_FILE, s); };
    state('miss');
    const a = api(env);
    if (!a) return say('no ACTIONS_CACHE_URL (cache server off); continuing without a cache');
    const exact = `${name}-${key}`;
    const hit = await lookup(a, [exact, `${name}-`], cacheVersion(paths));
    if (!hit) return say(`miss for ${exact}`);
    const tmp = path.join(os.tmpdir(), `ci-cache-${process.pid}.tgz`);
    try {
        const r = await fetch(hit.archiveLocation, { headers: a.headers, signal: AbortSignal.timeout(600_000) });
        if (!r.ok) throw new Error(`download HTTP ${r.status}`);
        fs.writeFileSync(tmp, Buffer.from(await r.arrayBuffer()));
        const x = spawnSync('tar', ['-xzf', tmp, '-C', '/'], { stdio: ['ignore', 'inherit', 'inherit'] });
        if (x.status !== 0) throw new Error(`tar -x exited ${x.status}`);
        const kind = hit.cacheKey === exact ? 'hit' : 'partial';
        state(kind);
        say(`${kind}: restored ${hit.cacheKey} (${(fs.statSync(tmp).size / 1048576).toFixed(0)} MB)`);
    } finally { fs.rmSync(tmp, { force: true }); }
}

async function save(name, key, paths, env = process.env) {
    const a = api(env);
    if (!a) return say('no ACTIONS_CACHE_URL; nothing saved');
    const state = env.CI_CACHE_STATE_FILE && fs.existsSync(env.CI_CACHE_STATE_FILE) ? fs.readFileSync(env.CI_CACHE_STATE_FILE, 'utf8') : '';
    if (state === 'hit') return say(`${name}-${key} was restored exactly; not saved again`);
    if (state === 'unreachable') return say('the cache server could not be reached at restore; nothing saved');
    const r0 = rel(paths);
    if (!r0.length) return say('none of the paths exist; nothing saved');
    const tmp = path.join(os.tmpdir(), `ci-cache-${process.pid}.tgz`);
    try {
        const t = spawnSync('tar', ['-czf', tmp, '-C', '/', ...r0], { stdio: ['ignore', 'inherit', 'inherit'] });
        if (t.status !== 0 && t.status !== 1) throw new Error(`tar -c exited ${t.status}`);
        const size = fs.statSync(tmp).size;
        const version = cacheVersion(paths);
        const res = await fetch(a.url('caches'), { method: 'POST', headers: { ...a.headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: `${name}-${key}`, version, cacheSize: size }), signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`reserve HTTP ${res.status} (another job may be saving the same key)`);
        const { cacheId } = await res.json();
        const fd = fs.openSync(tmp, 'r');
        try {
            for (let off = 0; off < size; off += CHUNK) {
                const len = Math.min(CHUNK, size - off);
                const buf = Buffer.alloc(len);
                fs.readSync(fd, buf, 0, len, off);
                const p = await fetch(a.url(`caches/${cacheId}`), { method: 'PATCH', headers: { ...a.headers, 'Content-Type': 'application/octet-stream',
                    'Content-Range': `bytes ${off}-${off + len - 1}/*` }, body: buf, signal: AbortSignal.timeout(300_000) });
                if (!p.ok) throw new Error(`upload HTTP ${p.status} at ${off}`);
            }
        } finally { fs.closeSync(fd); }
        const c = await fetch(a.url(`caches/${cacheId}`), { method: 'POST', headers: { ...a.headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ size }), signal: AbortSignal.timeout(60_000) });
        if (!c.ok) throw new Error(`commit HTTP ${c.status}`);
        say(`saved ${name}-${key} (${(size / 1048576).toFixed(0)} MB: ${r0.map((p) => '/' + p).join(' ')})`);
    } finally { fs.rmSync(tmp, { force: true }); }
}

async function main(argv) {
    const [cmd, ...rest] = argv;
    if (cmd === 'key') { console.log(fileKey(rest)); return; }
    const [name, key, ...paths] = rest;
    if (!['restore', 'save'].includes(cmd) || !/^[a-z0-9-]+$/.test(name || '') || !key || !paths.length) {
        console.error('usage: ci-cache.mjs key FILE... | restore|save NAME KEY PATH...'); process.exitCode = 2; return;
    }
    try { await (cmd === 'restore' ? restore : save)(name, key, paths); } catch (err) {
        let where = '';
        try { where = ` (cache server ${new URL(process.env.ACTIONS_CACHE_URL).host})`; } catch { /* no URL */ }
        // Packing the files takes half a minute: with no server at restore there is no point in it.
        if (cmd === 'restore' && err.cause?.code && process.env.CI_CACHE_STATE_FILE) fs.writeFileSync(process.env.CI_CACHE_STATE_FILE, 'unreachable');
        say(`${cmd} skipped: ${err.cause?.code || err.message}${where}`);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) await main(process.argv.slice(2));
