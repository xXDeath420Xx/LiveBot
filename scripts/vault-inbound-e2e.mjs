#!/usr/bin/env node
/*
 * End-to-end check for send-to-my-PC upload links ("vault desktop tier"). Run by hand at handover, against the deployed
 * site, with a real receiver installed on the owner's PC and a link made for the test. NOT part of CI.
 *
 *   node scripts/vault-inbound-e2e.mjs --link <upload link URL> [--size 3GiB] [--password <pw>] [--parallel 3] [--keep] [--dry-run]
 *
 *   --link       the full upload link, https://<host>/vault/in/<token>. The base URL comes from here only.
 *   --size       size of the random test file: bytes, or with KiB/MiB/GiB (default 3GiB). Written to a temp file in
 *                pieces (never held in memory) and hashed while it is written.
 *   --password   only for a password-protected link: posts the unlock form once and keeps the cookie.
 *   --abort-at   fraction (0-1) of the file at which one chunk is cut off mid-body, like a closed tab (default 0.5).
 *   --parallel   slices in flight at once, 1-6 (default 3, where the page starts). 1 is the old one-at-a-time behaviour.
 *   --keep       keep the temp file afterwards.
 *   --dry-run    validate the arguments, the link and the password, read the link's status, and stop.
 *
 * What it does: starts an upload through the public sender API, sends the file in the chunks the server asks for with a
 * SHA-256 per chunk, and follows the same rules as the page: 503 paused -> poll status until the PC is online and the
 * owner is not live; 409 -> jump to the offset it names; 429 -> wait Retry-After; network errors -> back off and re-read
 * the offset. Once, mid-way, it kills a chunk part-way through its body and resumes from GET .../uploads/:id. Then it
 * completes the upload and prints the SHA-256 and the PowerShell line to run on the PC.
 *
 * Prints no secrets: the link token is shown shortened, the password and cookie never.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KiB = 1024, MiB = KiB * 1024, GiB = MiB * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UNITS = { '': 1, b: 1, kib: KiB, kb: KiB, mib: MiB, mb: MiB, gib: GiB, gb: GiB };

export function parseSize(text) {
    const m = String(text ?? '').match(/^\s*(\d+(?:\.\d+)?)\s*(b|kib|mib|gib|kb|mb|gb)?\s*$/i);
    if (!m) return null;
    const n = Math.floor(Number(m[1]) * UNITS[(m[2] || '').toLowerCase()]);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseArgs(argv) {
    const out = { link: null, size: 3 * GiB, password: null, abortAt: 0.5, parallel: 3, keep: false, dryRun: false, help: false, errors: [] };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const val = () => { if (i + 1 >= argv.length) { out.errors.push(`${a} needs a value`); return null; } return argv[++i]; };
        if (a === '--link') out.link = val();
        else if (a === '--size') { const v = val(); const n = parseSize(v); if (n === null) out.errors.push(`bad --size: ${v}`); else out.size = n; }
        else if (a === '--password') out.password = val();
        else if (a === '--abort-at') { const v = Number(val()); if (!(v >= 0 && v <= 1)) out.errors.push('--abort-at must be between 0 and 1'); else out.abortAt = v; }
        else if (a === '--parallel') { const v = Number(val()); if (!(Number.isInteger(v) && v >= 1 && v <= 6)) out.errors.push('--parallel must be 1 to 6'); else out.parallel = v; }
        else if (a === '--keep') out.keep = true;
        else if (a === '--dry-run') out.dryRun = true;
        else if (a === '--help' || a === '-h') out.help = true;
        else out.errors.push(`unknown argument: ${a}`);
    }
    return out;
}

/** https://host/vault/in/<token> -> { base, origin, shown } (the token is never shown in full). */
export function parseLink(text) {
    let u;
    try { u = new URL(String(text)); } catch { return null; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    const m = u.pathname.match(/^\/vault\/in\/([A-Za-z0-9_-]{16,128})\/?$/);
    if (!m) return null;
    return { base: `${u.origin}/vault/in/${m[1]}`, origin: u.origin, shown: `${u.origin}/vault/in/${m[1].slice(0, 4)}...` };
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const fmt = (n) => (n >= GiB ? `${(n / GiB).toFixed(2)} GiB` : `${(n / MiB).toFixed(1)} MiB`);

/** One HTTP call with node:http(s) (Content-Length always set, as the server requires). Resolves { status, headers, json }. */
function call(method, url, { headers = {}, body = null, cutAfter = null } = {}) {
    return new Promise((resolve, reject) => {
        const u = new URL(url);
        const lib = u.protocol === 'https:' ? https : http;
        const h = { ...headers };
        if (body !== null) h['content-length'] = String(body.length);
        const req = lib.request(u, { method, headers: h, agent: false }, (res) => {
            const parts = [];
            res.on('data', (c) => parts.push(c));
            res.on('error', reject);
            res.on('end', () => {
                const text = Buffer.concat(parts).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch { /* not JSON */ }
                resolve({ status: res.statusCode, headers: res.headers, json, text });
            });
        });
        req.on('error', (err) => (cutAfter !== null ? resolve({ status: 0, cut: true }) : reject(err)));
        if (body === null) { req.end(); return; }
        if (cutAfter === null) { req.end(body); return; }
        // The "closed tab": send part of the body, then kill the socket without finishing the request.
        req.write(body.subarray(0, cutAfter), () => setTimeout(() => { req.destroy(); resolve({ status: 0, cut: true }); }, 100));
    });
}

async function makeFile(file, size) {
    const hash = crypto.createHash('sha256');
    const fd = fs.openSync(file, 'w');
    try {
        let done = 0, lastLog = 0;
        while (done < size) {
            const n = Math.min(8 * MiB, size - done);
            const buf = crypto.randomBytes(n);
            hash.update(buf);
            fs.writeSync(fd, buf, 0, n);
            done += n;
            if (done - lastLog >= 512 * MiB) { lastLog = done; log(`  generated ${fmt(done)}`); }
        }
    } finally { fs.closeSync(fd); }
    return hash.digest('hex');
}

function readSlice(fd, offset, length) {
    const buf = Buffer.allocUnsafe(length);
    let got = 0;
    while (got < length) {
        const n = fs.readSync(fd, buf, got, length - got, offset + got);
        if (n <= 0) throw new Error('file ended early');
        got += n;
    }
    return buf;
}

export async function main(argv = process.argv.slice(2)) {
    const args = parseArgs(argv);
    if (args.help || !argv.length) {
        console.log('usage: node scripts/vault-inbound-e2e.mjs --link <https://host/vault/in/token> [--size 3GiB] [--password pw] [--abort-at 0.5] [--parallel 3] [--keep] [--dry-run]');
        return args.help ? 0 : 2;
    }
    const link = args.link ? parseLink(args.link) : null;
    if (!args.link) args.errors.push('--link is required');
    else if (!link) args.errors.push('--link must look like https://<host>/vault/in/<token>');
    if (args.errors.length) { for (const e of args.errors) console.error(`error: ${e}`); return 2; }

    log(`link ${link.shown}`);
    const cookie = { value: null };
    const hdr = (extra = {}) => ({ ...(cookie.value ? { cookie: cookie.value } : {}), ...extra });
    const api = (p) => `${link.base}/api/${p}`;

    // Password links: post the unlock form once and keep the cookie.
    if (args.password !== null) {
        const form = `password=${encodeURIComponent(args.password)}`;
        const r = await call('POST', `${link.base}/unlock`, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: Buffer.from(form) });
        const set = [].concat(r.headers['set-cookie'] || []).map((c) => c.split(';')[0]).filter((c) => c.startsWith('cf_vault_in='));
        if (r.status !== 303 || !set.length) { console.error(`error: unlock refused (HTTP ${r.status})`); return 1; }
        cookie.value = set.join('; ');
        log('unlocked');
    }

    const st = await call('GET', api('status'), { headers: hdr() });
    if (st.status === 401 && st.json?.code === 'locked') { console.error('error: this link has a password; pass --password'); return 1; }
    if (st.status !== 200 || !st.json) { console.error(`error: link status failed (HTTP ${st.status})`); return 1; }
    log(`status: receiver ${st.json.receiver}, link ${st.json.linkState}, ${fmt(Number(st.json.linkRemainingBytes) || 0)} left on the link`);
    if (st.json.linkState !== 'active') { console.error(`error: the link is ${st.json.linkState}`); return 1; }
    if (args.size > Number(st.json.linkRemainingBytes)) { console.error(`error: --size ${fmt(args.size)} is more than the link allows`); return 1; }
    if (args.dryRun) { log('dry run: arguments and link are fine; nothing generated or sent'); return 0; }

    // 503 paused: poll status until the PC is online and the owner is not live ('online' means both).
    const waitReady = async (why) => {
        for (let i = 0; ; i++) {
            const s = await call('GET', api('status'), { headers: hdr() }).catch(() => null);
            const state = s?.json?.receiver;
            if (state === 'online') return;
            if (i % 6 === 0) log(`  paused (${why}); receiver is ${state || 'unreachable'}; waiting`);
            await sleep(Math.min(30000, 5000 + i * 1000));
        }
    };

    const name = `e2e-${crypto.randomBytes(4).toString('hex')}.bin`;
    const file = path.join(os.tmpdir(), name);
    log(`generating ${fmt(args.size)} of random data -> ${file}`);
    let fd = null;
    try {
        const sha = await makeFile(file, args.size);
        log(`file SHA-256 ${sha}`);
        fd = fs.openSync(file, 'r');

        let start;
        for (;;) {
            start = await call('POST', api('uploads'), { headers: hdr({ 'content-type': 'application/json' }), body: Buffer.from(JSON.stringify({ name, size: args.size })) });
            if (start.status !== 503) break;
            await waitReady('start');
        }
        if (start.status !== 200 || !start.json?.uploadId) { console.error(`error: could not start (HTTP ${start.status}: ${start.json?.error || start.json?.code || 'no detail'})`); return 1; }
        const { uploadId } = start.json;
        const chunk = Number(start.json.chunkBytes) || 16 * MiB;
        log(`upload ${uploadId.slice(0, 6)}... started, chunk ${fmt(chunk)}`);

        let offset = 0, aborted = false, backoff = 1000, resumes = 0, lastLog = 0;
        const reread = async () => {
            const r = await call('GET', api(`uploads/${uploadId}`), { headers: hdr() });
            if (r.status !== 200 || !Number.isSafeInteger(r.json?.offset)) throw new Error(`cannot read the offset (HTTP ${r.status})`);
            return r.json.offset;
        };

        const t0 = Date.now();
        while (offset < args.size) {
            // Up to --parallel slices in flight, like the page; answers read oldest first. The first one that does not
            // land stops new slices, the rest are let finish, then that answer is handled as before.
            const flight = [];
            let at = offset;
            let fail = null;
            const issue = () => {
                const start = at;
                const len = Math.min(chunk, args.size - start);
                const body = readSlice(fd, start, len);
                const headers = hdr({
                    'content-type': 'application/octet-stream', 'x-upload-offset': String(start),
                    'x-chunk-sha256': crypto.createHash('sha256').update(body).digest('hex'),
                });
                const cut = !aborted && start >= Math.floor(args.size * args.abortAt) && len > 1 ? Math.floor(len / 2) : null;
                if (cut !== null) { aborted = true; log(`  killing a chunk at ${fmt(start + cut)} (simulated closed tab), then resuming`); }
                flight.push(call('PATCH', api(`uploads/${uploadId}`), { headers, body, cutAfter: cut }).then((r) => ({ r }), (err) => ({ err })));
                at = start + len;
            };
            issue();
            while (flight.length) {
                while (!fail && flight.length < args.parallel && at < args.size) issue();
                const got = await flight.shift();
                if (!fail && got.r && got.r.status === 200 && Number.isSafeInteger(got.r.json?.offset)) {
                    offset = Math.max(offset, got.r.json.offset); backoff = 1000;
                    if (offset - lastLog >= 512 * MiB || offset >= args.size) { lastLog = offset; log(`  ${fmt(offset)} / ${fmt(args.size)} (${(offset / 1e6 / ((Date.now() - t0) / 1000)).toFixed(1)} MB/s)`); }
                    continue;
                }
                if (!fail) fail = got;
            }
            if (!fail) continue;
            if (fail.err) {
                log(`  network error (${fail.err.code || fail.err.message}); retrying in ${backoff / 1000}s`);
                await sleep(backoff); backoff = Math.min(60000, backoff * 2);
                offset = await reread().catch(() => offset);
                continue;
            }
            const r = fail.r;
            if (r.cut) { resumes++; await sleep(500); offset = await reread(); log(`  resumed from the server's offset ${offset}`); continue; }
            if (r.status === 409 && Number.isSafeInteger(r.json?.offset)) { offset = await reread().catch(() => r.json.offset); log(`  409: carrying on from offset ${offset}`); }
            else if (r.status === 503) {
                log(`  503 paused (${r.json?.paused || 'unknown'}); waiting for the PC`);
                await sleep(Math.max(1, Number(r.headers['retry-after']) || Number(r.json?.retryAfter) || 5) * 1000);
                await waitReady(r.json?.paused || 'paused');
                offset = await reread();
            } else if (r.status === 429) {
                const wait = Math.max(1, Number(r.headers['retry-after']) || 30);
                log(`  429: waiting ${wait}s`);
                await sleep(wait * 1000);
            } else { console.error(`error: chunk refused (HTTP ${r.status}: ${r.json?.error || r.json?.code || 'no detail'})`); return 1; }
        }
        const secs = (Date.now() - t0) / 1000;
        log(`sent ${fmt(args.size)} in ${secs.toFixed(0)} s: ${(args.size / 1e6 / secs).toFixed(1)} MB/s with ${args.parallel} slice(s) in flight`);

        for (;;) {
            const c = await call('POST', api(`uploads/${uploadId}/complete`), { headers: hdr() });
            if (c.status === 200 && c.json?.done) break;
            if (c.status === 503) { await sleep(Math.max(1, Number(c.headers['retry-after']) || 5) * 1000); await waitReady('complete'); continue; }
            if (c.status === 429) { await sleep(Math.max(1, Number(c.headers['retry-after']) || 30) * 1000); continue; }
            console.error(`error: complete refused (HTTP ${c.status}: ${c.json?.error || c.json?.code || 'no detail'})`); return 1;
        }
        const fin = await reread();
        log(`complete: server confirms ${fmt(fin)} of ${fmt(args.size)} (resumed after ${resumes} deliberate abort${resumes === 1 ? '' : 's'})`);
        console.log('');
        console.log(`SHA-256 sent: ${sha}`);
        console.log('On the PC, open the link folder under the vault folder (D:\\CertiFried Vault\\ by default) and run:');
        console.log(`  Get-FileHash -Algorithm SHA256 -LiteralPath "D:\\CertiFried Vault\\<link folder>\\${name}"`);
        console.log('The hash must equal the one above. The name may carry a " (2)" suffix if it already existed.');
        console.log('Also check that the owner DMs for start and finish arrived, and that the file has a Zone.Identifier stream:');
        console.log(`  Get-Content -LiteralPath "D:\\CertiFried Vault\\<link folder>\\${name}" -Stream Zone.Identifier`);
        return 0;
    } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
        if (args.keep) log(`kept ${file}`);
        else { try { fs.unlinkSync(file); } catch { /* gone */ } }
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().then((code) => process.exit(code), (err) => { console.error(`error: ${err?.message || err}`); process.exit(1); });
}
