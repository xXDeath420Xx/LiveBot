// Sender client for send-to-my-PC links (dashboard/public/js/vault-in-core.js + vault-in.js). DB-free.
// The pure helpers are tested directly; sendFile() is driven against an in-memory fake of the sender API
// that checks every slice's SHA-256, so resuming, pausing and retrying are proven without a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    resumeKey, nextDelay, sliceBounds, halveChunk, parseRetryAfter, retryDelay,
    fmtBytes, fmtDuration, createMeter, sendFile, UploadError, MAX_PARALLEL, DEFAULT_PARALLEL, REGROW_AFTER
} from '../dashboard/public/js/vault-in-core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MB = 1024 * 1024;

// ---------------------------------------------------------------- pure helpers

test('resumeKey: same file same key, any change of name, size or lastModified is a different file', () => {
    const f = { name: 'big.zip', size: 1000, lastModified: 1700000000000 };
    assert.equal(resumeKey('tok', f), 'tok|big.zip|1000|1700000000000');
    assert.equal(resumeKey('tok', { ...f }), resumeKey('tok', f));
    assert.notEqual(resumeKey('tok', { ...f, lastModified: f.lastModified + 1 }), resumeKey('tok', f));
    assert.notEqual(resumeKey('tok', { ...f, size: 1001 }), resumeKey('tok', f));
    assert.notEqual(resumeKey('tok', { ...f, name: 'Big.zip' }), resumeKey('tok', f));
    assert.notEqual(resumeKey('other', f), resumeKey('tok', f));
});

test('nextDelay: 2 s at the start with +-20 % jitter, doubling, never over 72 s', () => {
    for (let i = 0; i < 200; i++) {
        const d = nextDelay(0);
        assert.ok(d >= 1600 && d <= 2400, 'attempt 0: ' + d);
    }
    assert.equal(nextDelay(0, () => 0.5), 2000);
    assert.equal(nextDelay(1, () => 0.5), 4000);
    assert.equal(nextDelay(3, () => 0.5), 16000);
    assert.equal(nextDelay(5, () => 0.5), 60000);
    for (const a of [5, 6, 10, 50, 1000, Infinity, -3, NaN]) {
        for (const r of [0, 0.5, 0.999999, 1]) {
            const d = nextDelay(a, () => r);
            assert.ok(d >= 1600 && d <= 72000, a + ' ' + r + ' ' + d);
        }
    }
});

test('sliceBounds covers the file exactly, with a short last slice', () => {
    assert.deepEqual(sliceBounds(0, 10, 4), [0, 4]);
    assert.deepEqual(sliceBounds(4, 10, 4), [4, 8]);
    assert.deepEqual(sliceBounds(8, 10, 4), [8, 10]);
    assert.deepEqual(sliceBounds(0, 3, 4), [0, 3]);
    let off = 0, covered = 0;
    while (off < 1001) { const [s, e] = sliceBounds(off, 1001, 100); assert.equal(s, off); covered += e - s; off = e; }
    assert.equal(covered, 1001);
});

test('halveChunk halves down to 1 MiB and no further', () => {
    assert.equal(halveChunk(16 * MB), 8 * MB);
    assert.equal(halveChunk(3 * MB), 1.5 * MB);
    assert.equal(halveChunk(1.5 * MB), MB);
    assert.equal(halveChunk(MB), MB);
});

test('parseRetryAfter reads seconds and dates, ignores junk, caps at 5 minutes', () => {
    assert.equal(parseRetryAfter('15'), 15000);
    assert.equal(parseRetryAfter('0'), 0);
    assert.equal(parseRetryAfter('1.5'), 1500);
    assert.equal(parseRetryAfter('99999'), 300000);
    assert.equal(parseRetryAfter(null), null);
    assert.equal(parseRetryAfter(''), null);
    assert.equal(parseRetryAfter('soon'), null);
    const now = Date.parse('2026-11-29T10:00:00Z');
    assert.equal(parseRetryAfter('Sun, 29 Nov 2026 10:00:30 GMT', now), 30000);
    assert.equal(parseRetryAfter('Sun, 29 Nov 2026 09:00:00 GMT', now), 0);
});

test('retryDelay prefers the server\'s Retry-After over the backoff', () => {
    assert.equal(retryDelay(4, 7000, () => 0), 7000);
    assert.ok(retryDelay(4, 7000, () => 1) <= 7500);
    assert.equal(retryDelay(0, null, () => 0.5), 2000);
});

test('fmtBytes and fmtDuration are plain', () => {
    assert.equal(fmtBytes(0), '0 B');
    assert.equal(fmtBytes(1536), '1.5 KB');
    assert.equal(fmtBytes(250 * 1024 ** 3), '250 GB');
    assert.equal(fmtBytes(92.4 * 1024 ** 3), '92.4 GB');
    assert.equal(fmtDuration(20), 'under a minute');
    assert.equal(fmtDuration(600), '10 min');
    assert.equal(fmtDuration(3 * 3600 + 20 * 60), '3 h 20 min');
    assert.equal(fmtDuration(26 * 3600), '1 d 2 h');
    assert.equal(fmtDuration(NaN), '');
});

test('createMeter: speed over the window, nothing until two samples, reset after a pause', () => {
    const m = createMeter(10000);
    assert.equal(m.rate(), 0);
    m.add(0, 0);
    assert.equal(m.rate(), 0);
    m.add(10 * MB, 2000);
    assert.equal(m.rate(), 5 * MB);
    m.add(30 * MB, 4000);
    assert.equal(m.rate(), 7.5 * MB);
    m.reset();
    assert.equal(m.rate(), 0);
});

// ---------------------------------------------------------------- fake sender API

function makeFile(size, name = 'big.bin') {
    const bytes = crypto.randomBytes(size);
    const blob = new Blob([bytes]);
    return { file: Object.assign(blob, { name, lastModified: 1700000000000 }), bytes };
}
const sha = async (blob) => crypto.createHash('sha256').update(Buffer.from(await blob.arrayBuffer())).digest('hex');
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

// A sender API in memory. `script` is a list of one-shot hooks that can answer a request before the normal handling.
function fakeApi({ size, receiver = 'online', chunkBytes = 4 * MB, hooks = [] } = {}) {
    const st = {
        receiver, received: Buffer.alloc(0), started: 0, done: false, chunkBytes,
        log: [], statusPolls: 0, patchBodies: 0, sizes: [], hooks: [...hooks], uploads: new Map()
    };
    st.fetch = async (url, init = {}) => {
        const u = new URL(url, 'http://x');
        const method = init.method || 'GET';
        const p = u.pathname.replace('/vault/in/T/api', '');
        st.log.push(method + ' ' + p);
        for (let i = 0; i < st.hooks.length; i++) {
            const h = st.hooks[i];
            if (h.match(method, p, init, st)) {
                if (h.once !== false) st.hooks.splice(i, 1);
                const out = await h.reply(init, st);
                if (out === 'throw') throw new TypeError('network down');
                if (out) return out;
                break;
            }
        }
        if (method === 'GET' && p === '/status') { st.statusPolls++; return json(200, { receiver: st.receiver, linkRemainingBytes: 1, linkState: 'active' }); }
        if (method === 'POST' && p === '/uploads') {
            const b = JSON.parse(init.body);
            st.started++; st.name = b.name; st.size = b.size;
            return json(200, { uploadId: 'u1', chunkBytes: st.chunkBytes });
        }
        let m;
        if ((m = p.match(/^\/uploads\/([^/]+)$/))) {
            if (m[1] !== 'u1') return json(404, { error: 'No such upload.', code: 'unknown_upload' });
            if (method === 'GET') return json(200, { uploadId: 'u1', name: st.name, size: st.size ?? size, offset: st.received.length, done: st.done, chunkBytes: st.chunkBytes });
            if (method === 'PATCH') {
                if (st.receiver !== 'online') return json(503, { paused: 'offline', retryAfter: 15 }, { 'Retry-After': '15' });
                const off = Number(init.headers['X-Upload-Offset']);
                if (off !== st.received.length) return json(409, { offset: st.received.length });
                const body = Buffer.from(await init.body.arrayBuffer());
                if (init.headers['X-Chunk-Sha256'] && init.headers['X-Chunk-Sha256'] !== crypto.createHash('sha256').update(body).digest('hex')) {
                    return json(400, { error: 'Checksum mismatch.', code: 'bad_sha256' });
                }
                st.patchBodies++; st.sizes.push(body.length);
                st.received = Buffer.concat([st.received, body]);
                return json(200, { offset: st.received.length });
            }
        }
        if (method === 'POST' && p === '/uploads/u1/complete') {
            if (st.received.length !== (st.size ?? size)) return json(409, { offset: st.received.length });
            st.done = true;
            return json(200, { done: true });
        }
        return json(404, { error: 'nope', code: 'not_found' });
    };
    return st;
}

function run(st, file, extra = {}) {
    const sleeps = [], states = [], progress = [];
    const o = {
        api: '/vault/in/T/api', fetchFn: st.fetch, file, digest: sha, mode: 'new', chunkBytes: st.chunkBytes,
        sleep: async (ms) => { sleeps.push(ms); if (extra.onSleep) extra.onSleep(ms, st); },
        onState: (s) => { if (states[states.length - 1] !== s) states.push(s); },
        onProgress: (off, size) => progress.push(off),
        rand: () => 0.5, ...extra
    };
    delete o.onSleep;
    return { promise: sendFile(o), sleeps, states, progress };
}

const patchHook = (reply, n = 1) => {
    let left = n;
    return { match: (m, p) => m === 'PATCH' && left > 0, reply: (...a) => { left--; return reply(...a); }, once: false };
};

// ---------------------------------------------------------------- sendFile

test('a file goes up slice by slice, every slice hashed, and arrives byte for byte', async () => {
    const { file, bytes } = makeFile(10 * MB + 123);
    const st = fakeApi({ size: file.size });
    const r = run(st, file);
    const out = await r.promise;
    assert.equal(out.uploadId, 'u1');
    assert.ok(st.received.equals(bytes));
    assert.deepEqual(st.sizes, [4 * MB, 4 * MB, 2 * MB + 123]);
    assert.ok(st.done);
    assert.deepEqual(r.states, ['uploading']);
    assert.equal(r.progress[r.progress.length - 1], file.size);
    assert.equal(r.sleeps.length, 0);
});

test('503 offline: no bodies are sent while the PC is offline, the status is polled, then it resumes from the confirmed offset', async () => {
    const { file, bytes } = makeFile(10 * MB);
    const st = fakeApi({ size: file.size });
    // go offline after the first slice
    st.hooks.push({ match: (m, p, i, s) => m === 'PATCH' && s.received.length === 4 * MB, reply: async (i, s) => { s.receiver = 'offline'; return null; } });
    const r = run(st, file, {
        onSleep: (ms, s) => { if (s.statusPolls === 2) s.receiver = 'online'; }
    });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.deepEqual(r.states, ['uploading', 'paused_offline', 'uploading']);
    // exactly one refused body, then only status polls until the PC is back
    const afterOffline = st.log.slice(st.log.indexOf('GET /status') - 1);
    assert.equal(afterOffline[0], 'PATCH /uploads/u1');
    const firstPatchAfter = afterOffline.slice(1).findIndex(l => l.startsWith('PATCH'));
    assert.ok(afterOffline.slice(1, 1 + firstPatchAfter).every(l => l === 'GET /status' || l === 'GET /uploads/u1'));
    assert.equal(afterOffline[firstPatchAfter], 'GET /uploads/u1', 'the offset is re-read just before the body is sent again');
    assert.ok(st.statusPolls >= 2);
    // the waits are the 2 s doubling backoff
    assert.ok(r.sleeps[0] === 2000 && r.sleeps[1] === 4000, r.sleeps.join());
    assert.equal(st.sizes.length, 3);
});

test('503 live (owner streaming) pauses the same way and waits for online', async () => {
    const { file, bytes } = makeFile(5 * MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push(patchHook(async (i, s) => { s.receiver = 'live'; return json(503, { paused: 'live', retryAfter: 60 }, { 'Retry-After': '60' }); }));
    const r = run(st, file, { onSleep: (ms, s) => { if (s.statusPolls >= 1) s.receiver = 'online'; } });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(r.states.includes('paused_offline'));
});

test('503 busy is "Paused: retrying" and honours Retry-After without polling status', async () => {
    const { file } = makeFile(2 * MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push(patchHook(async () => json(503, { paused: 'busy', retryAfter: 5 }, { 'Retry-After': '5' })));
    const r = run(st, file);
    await r.promise;
    assert.ok(r.states.includes('paused_retry'));
    assert.ok(!r.states.includes('paused_offline'));
    assert.equal(st.statusPolls, 0);
    assert.ok(r.sleeps[0] >= 5000 && r.sleeps[0] <= 5500, String(r.sleeps[0]));
});

test('409 jumps to the returned offset (a chunk landed but its answer was lost)', async () => {
    const { file, bytes } = makeFile(10 * MB);
    const st = fakeApi({ size: file.size });
    // the first PATCH is applied by the server, but the answer never arrives
    st.hooks.push({
        match: (m, p, i, s) => m === 'PATCH' && s.received.length === 0,
        reply: async (init, s) => { s.received = Buffer.from(await init.body.arrayBuffer()); return 'throw'; }
    });
    const r = run(st, file);
    await r.promise;
    assert.ok(st.received.equals(bytes), 'no gap, no duplicate');
    assert.ok(r.states.includes('paused_retry'));
    assert.equal(st.sizes.length, 2, 'only the slices after the lost one were sent again');
});

test('after a dead fetch or a 5xx the offset is re-read before resending: a slice that landed is not sent again', async () => {
    for (const reply of [
        async (init, s) => { s.received = Buffer.from(await init.body.arrayBuffer()); return 'throw'; },
        async (init, s) => { s.received = Buffer.from(await init.body.arrayBuffer()); return json(503, { paused: 'busy', retryAfter: 5 }); },
        async (init, s) => { s.received = Buffer.from(await init.body.arrayBuffer()); return json(502, { error: 'Bad gateway.' }); },
        async (init, s) => { s.received = Buffer.from(await init.body.arrayBuffer()); return json(500, { error: 'Oops.' }); },
    ]) {
        const { file, bytes } = makeFile(8 * MB);
        const st = fakeApi({ size: file.size });
        const offsets = [];
        const orig = st.fetch;
        st.fetch = async (u, i) => { if (i && i.method === 'PATCH') offsets.push(Number(i.headers['X-Upload-Offset'])); return orig(u, i); };
        // the first slice lands on the PC, but the sender only sees a failure
        st.hooks.push({ match: (m, p, i, s) => m === 'PATCH' && s.received.length === 0, reply });
        await run(st, file, { fetchFn: st.fetch }).promise;
        assert.ok(st.received.equals(bytes), 'no gap, no duplicate');
        assert.deepEqual([offsets[0], offsets[1], offsets.filter((o) => o === 0).length], [0, 4 * MB, 1], 'the landed slice is never sent again: ' + offsets.join());
        assert.ok(st.log.includes('GET /uploads/u1'));
    }
});

test('a request with no progress for stallMs is aborted and becomes a retry, not a hang', async () => {
    const { file, bytes } = makeFile(2 * MB);
    const st = fakeApi({ size: file.size });
    let signals = 0;
    // the first PATCH never answers (a dead connection): only the abort ends it
    st.hooks.push({
        match: (m) => m === 'PATCH',
        reply: (init) => new Promise((resolve, reject) => {
            if (init.signal) { signals++; init.signal.addEventListener('abort', () => reject(new Error('aborted'))); }
        }),
    });
    const r = run(st, file, { stallMs: 40 });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(signals, 1, 'the request carried an abort signal');
    assert.ok(r.states.includes('paused_retry'));

    // an answer whose body stops coming is a dead fetch too
    const st2 = fakeApi({ size: file.size });
    st2.hooks.push({
        match: (m) => m === 'PATCH',
        reply: (init) => ({ status: 200, headers: new Headers(), json: () => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))) }),
    });
    await run(st2, file, { stallMs: 40 }).promise;
    assert.ok(st2.received.equals(bytes));
});

test('413 halves the slice (min 1 MiB) and carries on; at 1 MiB it gives up with a plain sentence', async () => {
    const { file, bytes } = makeFile(6 * MB);
    const st = fakeApi({ size: file.size, chunkBytes: 8 * MB });
    st.hooks.push({ match: (m, p, i) => m === 'PATCH' && i.body.size > 2 * MB, reply: async () => json(413, { error: 'Too large.', code: 'too_large' }), once: false });
    const r = run(st, file, { chunkBytes: 8 * MB });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(st.sizes.every(s => s <= 2 * MB), st.sizes.join());

    const st2 = fakeApi({ size: file.size });
    st2.hooks.push({ match: (m) => m === 'PATCH', reply: async () => json(413, { error: 'Too large.', code: 'too_large' }), once: false });
    await assert.rejects(run(st2, file).promise, (e) => e instanceof UploadError && e.status === 413);
});

test('429 waits for Retry-After and loses no progress', async () => {
    const { file, bytes } = makeFile(10 * MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push({ match: (m, p, i, s) => m === 'PATCH' && s.received.length === 4 * MB, reply: async () => json(429, { error: 'Slow down.', code: 'rate_limited' }, { 'Retry-After': '30' }) });
    const r = run(st, file);
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(r.sleeps.some(ms => ms >= 30000 && ms <= 30500), r.sleeps.join());
    assert.deepEqual(st.sizes, [4 * MB, 4 * MB, 2 * MB]);
    assert.ok(r.states.includes('paused_retry'));
});

test('429 without Retry-After backs off 2 s, 4 s...', async () => {
    const { file } = makeFile(MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push(patchHook(async () => json(429, { error: 'Slow down.', code: 'rate_limited' }), 3));
    const r = run(st, file);
    await r.promise;
    assert.deepEqual(r.sleeps, [2000, 4000, 8000]);
});

test('a dropped connection retries with backoff, with no limit on how long the PC stays away', async () => {
    const { file, bytes } = makeFile(2 * MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push(patchHook(async () => 'throw', 12));
    const r = run(st, file);
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(r.sleeps.length, 12);
    assert.ok(r.sleeps.every(ms => ms <= 72000));
    assert.equal(r.sleeps[11], 60000);
});

test('corrupt slice (bad_sha256) is resent; endless corruption stops with a sentence', async () => {
    const { file, bytes } = makeFile(2 * MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push(patchHook(async () => json(400, { error: 'Checksum mismatch.', code: 'bad_sha256' }), 2));
    await run(st, file).promise;
    assert.ok(st.received.equals(bytes));

    const st2 = fakeApi({ size: file.size });
    st2.hooks.push({ match: (m) => m === 'PATCH', reply: async () => json(400, { error: 'Checksum mismatch.', code: 'bad_sha256' }), once: false });
    await assert.rejects(run(st2, file).promise, /damaged/);
});

test('a start refused for a plain reason shows the server\'s own sentence', async () => {
    const { file } = makeFile(MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push({ match: (m, p) => m === 'POST' && p === '/uploads', reply: async () => json(413, { error: 'That is more than this link has room for.', code: 'link_full' }) });
    await assert.rejects(run(st, file).promise, (e) => e.message === 'That is more than this link has room for.' && e.code === 'link_full');
});

test('a start while the PC has never reported waits for it to come online, then starts', async () => {
    const { file, bytes } = makeFile(MB);
    const st = fakeApi({ size: file.size, receiver: 'offline' });
    st.hooks.push({ match: (m, p) => m === 'POST' && p === '/uploads', reply: async () => json(503, { error: 'The computer has not reported yet.', code: 'no_report' }) });
    const r = run(st, file, { onSleep: (ms, s) => { s.receiver = 'online'; } });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(r.states.includes('paused_offline'));
});

test('401 locked stops with code "locked" so the page can show the unlock form again', async () => {
    const { file } = makeFile(MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push(patchHook(async () => json(401, { error: 'Enter the password.', code: 'locked' })));
    await assert.rejects(run(st, file).promise, (e) => e.code === 'locked');
    // and while paused, polling the status notices it too
    const st2 = fakeApi({ size: file.size, receiver: 'offline' });
    st2.hooks.push({ match: (m, p) => m === 'GET' && p === '/status', reply: async () => json(401, { error: 'Enter the password.', code: 'locked' }) });
    await assert.rejects(run(st2, file).promise, (e) => e.code === 'locked');
});

test('resuming: a stored upload id continues at the confirmed offset and starts nothing new', async () => {
    const { file, bytes } = makeFile(10 * MB);
    const st = fakeApi({ size: file.size });
    st.size = file.size; st.name = file.name;
    st.received = bytes.subarray(0, 4 * MB);
    const r = run(st, file, { uploadId: 'u1' });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(st.started, 0);
    assert.deepEqual(st.sizes, [4 * MB, 2 * MB]);
    assert.equal(r.progress[0], 4 * MB);
});

test('resuming an upload that is gone starts again on a normal link, and says so on a resume-only link', async () => {
    const { file, bytes } = makeFile(MB);
    const gone = () => ({ match: (m, p) => m === 'GET' && p === '/uploads/u1', reply: async () => json(410, { error: 'Abandoned.', code: 'abandoned' }) });
    const st = fakeApi({ size: file.size });
    st.hooks.push(gone());
    await run(st, file, { uploadId: 'u1' }).promise;
    assert.equal(st.started, 1);
    assert.ok(st.received.equals(bytes));

    const st2 = fakeApi({ size: file.size });
    st2.hooks.push(gone());
    await assert.rejects(run(st2, file, { uploadId: 'u1', mode: 'resume' }).promise, (e) => e.code === 'gone');
    assert.equal(st2.started, 0);
});

test('a stored upload of a different size is not resumed into', async () => {
    const { file, bytes } = makeFile(MB);
    const st = fakeApi({ size: file.size });
    st.size = file.size + 5; // the server's upload u1 belongs to some other file of this name
    st.hooks.push({ match: (m, p) => m === 'POST' && p === '/uploads', reply: async (i, s) => { s.size = file.size; return null; } });
    await run(st, file, { uploadId: 'u1' }).promise;
    assert.equal(st.started, 1);
    assert.ok(st.received.equals(bytes));
});

test('the offset the server confirms after completion is trusted: 409 on complete resends the missing tail', async () => {
    const { file, bytes } = makeFile(3 * MB);
    const st = fakeApi({ size: file.size });
    st.hooks.push({ match: (m, p) => m === 'POST' && p.endsWith('/complete'), reply: async (i, s) => { s.received = s.received.subarray(0, MB); return json(409, { offset: MB }); } });
    await run(st, file).promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(st.done);
});

test('when the browser cannot hash, slices are sent without X-Chunk-Sha256', async () => {
    const { file, bytes } = makeFile(MB);
    const st = fakeApi({ size: file.size });
    const seen = [];
    const orig = st.fetch;
    st.fetch = async (u, i) => { if (i && i.method === 'PATCH') seen.push(Object.keys(i.headers)); return orig(u, i); };
    await run(st, file, { digest: async () => null, fetchFn: st.fetch }).promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(seen.length && seen.every(h => !h.includes('X-Chunk-Sha256')));
});

test('slice size climbs back after transient 504s, but never above a 413 ceiling', async () => {
    const { file, bytes } = makeFile(40 * MB);
    const st = fakeApi({ size: file.size, chunkBytes: 8 * MB });
    // one 504 on the first slice: 8 -> 4 MiB; then everything works, so it must grow back to 8 MiB
    st.hooks.push(patchHook(async () => json(504, { error: 'Timeout.' }), 1));
    await run(st, file, { chunkBytes: 8 * MB }).promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(st.sizes[0], 4 * MB);
    assert.equal(Math.max(...st.sizes), 8 * MB, 'grew back: ' + st.sizes.join());
    assert.ok(st.sizes.every(x => x <= 8 * MB));

    // a 413 for anything over 2 MiB sets a ceiling; a later run of successes must not exceed it
    const f2 = makeFile(40 * MB);
    const st2 = fakeApi({ size: f2.file.size, chunkBytes: 8 * MB });
    st2.hooks.push({ match: (m, p, i) => m === 'PATCH' && i.body.size > 2 * MB, reply: async () => json(413, { error: 'Too large.' }), once: false });
    await run(st2, f2.file, { chunkBytes: 8 * MB }).promise;
    assert.ok(st2.received.equals(f2.bytes));
    assert.ok(st2.sizes.every(x => x <= 2 * MB), st2.sizes.join());
});

test('two "busy" answers in a row for the same slice halve it (a slow uplink gives up mid-slice); it grows back later', async () => {
    const { file, bytes } = makeFile(48 * MB);
    const st = fakeApi({ size: file.size, chunkBytes: 4 * MB });
    st.hooks.push(patchHook(async () => json(503, { paused: 'busy', retryAfter: 5 }, { 'Retry-After': '5' }), 2));
    const r = run(st, file);
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(st.sizes[0], 2 * MB, 'halved after the second busy: ' + st.sizes.join());
    assert.equal(Math.max(...st.sizes), 4 * MB, 'grew back: ' + st.sizes.join());
    assert.equal(st.statusPolls, 0, 'busy never polls the status');

    // one busy alone, or two at different offsets, keep the size
    const one = fakeApi({ size: 8 * MB, chunkBytes: 4 * MB });
    const f1 = makeFile(8 * MB);
    one.hooks.push(patchHook(async () => json(503, { paused: 'busy', retryAfter: 5 }), 1));
    await run(one, f1.file).promise;
    assert.deepEqual(one.sizes, [4 * MB, 4 * MB]);
});

test('two dead fetches in a row for the same slice halve it too, down to the 1 MiB floor', async () => {
    const { file, bytes } = makeFile(6 * MB);
    const st = fakeApi({ size: file.size, chunkBytes: 4 * MB });
    st.hooks.push(patchHook(async () => 'throw', 8));
    await run(st, file).promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(st.sizes[0], MB, '4 -> 2 -> 1 MiB and no lower: ' + st.sizes.join());
    assert.ok(st.sizes.every((x) => x >= MB));
});

test('a long run of 5xx answers (restart, tunnel blip) never fails the upload', async () => {
    const { file, bytes } = makeFile(2 * MB);
    const st = fakeApi({ size: file.size });
    let n = 0;
    st.hooks.push({ match: (m) => m === 'PATCH' && n < 30, reply: async () => { n++; return json([500, 502, 504, 520, 530][n % 5], { error: 'Server error.' }); }, once: false });
    const r = run(st, file);
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(n >= 30);
    assert.ok(r.sleeps.every(ms => ms <= 72000));
    // an unexpected 4xx is still fatal
    const st2 = fakeApi({ size: file.size });
    st2.hooks.push({ match: (m) => m === 'PATCH', reply: async () => json(418, { error: 'Teapot.' }), once: false });
    await assert.rejects(run(st2, file).promise, /Teapot/);
});

test('a rejected fetch while the PC is offline sends no body again until it is online', async () => {
    const { file, bytes } = makeFile(8 * MB);
    const st = fakeApi({ size: file.size });
    // the 2nd slice is refused early by the server and the browser reports only a network error
    st.hooks.push({ match: (m, p, i, s) => m === 'PATCH' && s.received.length === 4 * MB, reply: async (i, s) => { s.receiver = 'offline'; s.failIdx = s.log.length - 1; return 'throw'; } });
    const r = run(st, file, { onSleep: (ms, s) => { if (s.statusPolls >= 3) s.receiver = 'online'; } });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(r.states.includes('paused_offline'));
    assert.equal(st.log[st.failIdx + 1], 'GET /status', 'status is asked straight after the failed slice, before any body is repeated');
    const i = st.log.indexOf('GET /status');
    const j = st.log.indexOf('PATCH /uploads/u1', i);
    assert.ok(st.log.slice(i, j).every(l => l === 'GET /status' || l === 'GET /uploads/u1'), 'no body between the failure and the re-read');
    assert.equal(st.log[j - 1], 'GET /uploads/u1', 'the offset is re-read before the next body');
    assert.ok(st.patchBodies === 2);

    // the status call failing too just backs off and tries again
    const st2 = fakeApi({ size: file.size });
    st2.hooks.push(patchHook(async () => 'throw', 1));
    st2.hooks.push({ match: (m, p) => m === 'GET' && p === '/status', reply: async () => 'throw' });
    await run(st2, file).promise;
    assert.ok(st2.received.equals(bytes));
});

// ---------------------------------------------------------------- the page script and its wiring

// ---------------------------------------------------------------- pipelined sending (o.parallel)

// Like the relay: slices may be in flight together; each must start where the one before it ends, they land strictly in
// offset order, and when one does not land the ones behind it are answered 409 with where the upload stands.
function pipeApi({ size, chunkBytes = 4 * MB, hooks = [], concurrentMs = 0 } = {}) {
    const st = fakeApi({ size, chunkBytes, hooks });
    st.reserved = 0; st.tail = Promise.resolve(); st.active = 0; st.maxActive = 0; st.offsets = [];
    st.handlePatch = async (init) => {
        const off = Number(init.headers['X-Upload-Offset']);
        st.offsets.push(off);
        if (off < st.received.length || off !== st.reserved) return json(409, { offset: st.received.length });
        st.reserved = off + init.body.size;
        st.active++; st.maxActive = Math.max(st.maxActive, st.active);
        const before = st.tail;
        let release;
        st.tail = new Promise((r) => { release = r; });
        try {
            // concurrentMs: each slice spends that long on the way whatever else is in flight (latency-bound, so more in
            // flight is faster); otherwise slices are handled one after another (bandwidth-bound).
            if (concurrentMs) await new Promise((r) => setTimeout(r, concurrentMs));
            await before;
            if (!concurrentMs) await new Promise((r) => setTimeout(r, 60));
            if (off !== st.received.length) return json(409, { offset: st.received.length });
            const body = Buffer.from(await init.body.arrayBuffer());
            if (init.headers['X-Chunk-Sha256'] !== crypto.createHash('sha256').update(body).digest('hex')) return json(400, { error: 'Checksum mismatch.', code: 'bad_sha256' });
            st.patchBodies++; st.sizes.push(body.length);
            st.received = Buffer.concat([st.received, body]);
            return json(200, { offset: st.received.length });
        } finally {
            st.active--;
            if (st.reserved > st.received.length && st.active === 0) st.reserved = st.received.length;
            release();
        }
    };
    const plain = st.fetch;
    st.fetch = async (url, init = {}) => {
        const p = new URL(url, 'http://x').pathname.replace('/vault/in/T/api', '');
        if ((init.method || 'GET') !== 'PATCH' || p !== '/uploads/u1') return plain(url, init);
        st.log.push('PATCH ' + p);
        for (let i = 0; i < st.hooks.length; i++) {
            const h = st.hooks[i];
            if (h.match('PATCH', p, init, st)) {
                if (h.once !== false) st.hooks.splice(i, 1);
                const out = await h.reply(init, st);
                if (out === 'throw') throw new TypeError('network down');
                if (out) return out;
                break;
            }
        }
        if (st.receiver !== 'online') return json(503, { paused: 'offline', retryAfter: 15 }, { 'Retry-After': '15' });
        return st.handlePatch(init);
    };
    return st;
}

test('parallel 3: three slices go at once, each hashed, and the file arrives byte for byte in order', async () => {
    const { file, bytes } = makeFile(22 * MB + 5);
    const st = pipeApi({ size: file.size });
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3 });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(st.maxActive, 3, 'three in flight');
    assert.deepEqual(st.offsets, [0, 4, 8, 12, 16, 20].map((n) => n * MB), 'every slice sent once');
    assert.deepEqual(r.states, ['uploading']);
    assert.equal(r.sleeps.length, 0);
    assert.ok(r.progress.every((v, i) => i === 0 || v >= r.progress[i - 1]), 'progress never goes back');
    assert.ok(st.done);
});

test('parallel 3: a busy answer mid-pipeline stops new slices, lets the rest finish, then resumes from the confirmed offset', async () => {
    const { file, bytes } = makeFile(24 * MB);
    let n = 0;
    const st = pipeApi({ size: file.size, hooks: [{ match: (m) => m === 'PATCH' && ++n === 2, reply: async () => { return json(503, { paused: 'busy', retryAfter: 5 }, { 'Retry-After': '5' }); } }] });
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3 });
    await r.promise;
    assert.ok(st.received.equals(bytes), 'no gap, no duplicate');
    assert.ok(r.states.includes('paused_retry'));
    assert.equal(st.sizes.reduce((a, b) => a + b, 0), file.size, 'every byte landed exactly once');
    const busyAt = st.log.indexOf('PATCH /uploads/u1', st.log.indexOf('PATCH /uploads/u1') + 1);
    assert.ok(st.log.slice(busyAt).includes('GET /uploads/u1'), 'the offset is re-read before sending again');
    assert.ok(r.sleeps[0] >= 5000 && r.sleeps[0] <= 5500, String(r.sleeps[0]));
});

test('parallel 3: a slice that landed but whose answer was lost, with slices behind it landing: nothing is sent twice', async () => {
    const { file, bytes } = makeFile(16 * MB);
    const st = pipeApi({ size: file.size });
    st.hooks.push({ match: (m, p, i) => m === 'PATCH' && i.headers['X-Upload-Offset'] === '0', reply: async (init, s) => { await s.handlePatch(init); return 'throw'; } });
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3 });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.deepEqual(st.offsets, [0, 4, 8, 12].map((x) => x * MB), 'each slice once: ' + st.offsets.join());
    assert.ok(r.progress.includes(12 * MB), 'the slices behind the lost answer were counted');
});

test('parallel 3: a corrupt slice mid-pipeline is resent with the ones behind it, and the file is whole', async () => {
    const { file, bytes } = makeFile(20 * MB);
    let n = 0;
    const st = pipeApi({ size: file.size });
    // the second slice arrives damaged once
    st.hooks.push({ match: (m) => m === 'PATCH' && ++n === 2, reply: async (init, s) => { const h = { ...init.headers, 'X-Chunk-Sha256': '0'.repeat(64) }; return s.handlePatch({ ...init, headers: h }); } });
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3 });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(st.offsets.filter((o) => o === 4 * MB).length, 2, 'the damaged slice went twice');
});

test('parallel is clamped to 1..MAX_PARALLEL; the default is one slice at a time', async () => {
    for (const [p, want] of [[undefined, 1], [0, 1], [2, 2], [99, MAX_PARALLEL]]) {
        const { file } = makeFile(48 * MB);
        const st = pipeApi({ size: file.size });
        await run(st, file, { fetchFn: st.fetch, parallel: p }).promise;
        assert.equal(st.maxActive, want, String(p));
    }
    assert.equal(DEFAULT_PARALLEL, 3);
    assert.equal(MAX_PARALLEL, 6);
    const page = fs.readFileSync(path.join(ROOT, 'dashboard/public/js/vault-in.js'), 'utf8');
    assert.match(page, /parallel: 3,/);
    assert.match(page, /maxParallel: 6,/);
});

test('parallel 3 against a server that takes one slice at a time (409 for the ones sent ahead): no backoff, nothing lost', async () => {
    const { file, bytes } = makeFile(18 * MB);
    const st = fakeApi({ size: file.size });
    const r = run(st, file, { parallel: 3 });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(r.sleeps.length, 0, 'never stuck: ' + r.sleeps.join());
    assert.ok(r.progress.every((v, i) => i === 0 || v >= r.progress[i - 1]), 'progress never goes back');
});

// A slow uplink shared by the slices in flight (processor sharing, as TCP streams share a line): each body goes up at
// bytesPerMs divided by the number going up. The server side is pipeApi's (in order, 409 behind a failure).
function slowLinkApi({ size, chunkBytes, bytesPerMs }) {
    const st = pipeApi({ size, chunkBytes });
    st.aborts = 0;
    const up = new Set();
    let timer = null;
    let last = 0;
    // The line moves bytes for the time that really passed, not a fixed 5 ms per tick: on a loaded CI runner the
    // ticks come late, and a per-tick share made the line slower than bytesPerMs while the upload's stall wait kept
    // real time, so a slice was aborted with nothing wrong (CI runs 408 and 410, 2026-12-11).
    const tick = () => {
        const now = performance.now();
        const share = (bytesPerMs * (now - last)) / Math.max(1, up.size);
        last = now;
        for (const a of [...up]) { a.left -= share; if (a.left <= 0) { up.delete(a); a.done(); } }
        timer = up.size ? setTimeout(tick, 5) : null;
    };
    const send = (n, signal) => new Promise((resolve, reject) => {
        const a = { left: n, done: resolve };
        up.add(a);
        if (signal) signal.addEventListener('abort', () => { if (up.delete(a)) { st.aborts++; reject(new Error('aborted')); } });
        if (!timer) { last = performance.now(); timer = setTimeout(tick, 5); }
    });
    const handle = st.handlePatch;
    st.handlePatch = (init) => {
        const sent = send(init.body.size, init.signal);
        const blob = init.body;
        return handle({ ...init, body: { size: blob.size, arrayBuffer: async () => { await sent; return blob.arrayBuffer(); } } });
    };
    return st;
}

test('a slow uplink with 3 in flight finishes without a single aborted slice (each wait counts the slices sharing it)', async () => {
    // One 64 KiB slice alone takes ~110 ms; the stall wait is 150 ms: like 16 MiB slices on a ~0.6 Mbit/s line with the
    // 5-minute wait. Before, the third slice of a round had to carry three slices' worth inside one wait and was aborted.
    const KB = 1024;
    const { file, bytes } = makeFile(24 * 64 * KB);
    const st = slowLinkApi({ size: file.size, chunkBytes: 64 * KB, bytesPerMs: (64 * KB) / 110 });
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3, stallMs: 150, minChunk: 16 * KB, chunkBytes: 64 * KB });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(st.aborts, 0, 'no slice was aborted');
    assert.ok(!r.states.includes('paused_retry'), r.states.join());
    assert.ok(st.maxActive >= 2, 'still pipelined: ' + st.maxActive);
});

test('a slice that stalls drops the upload to one slice at a time; it goes back to the pipeline only after a long clean run', async () => {
    const { file, bytes } = makeFile(44 * MB);
    const st = pipeApi({ size: file.size, chunkBytes: MB });
    let stalls = 1;
    // The first PATCH never answers: only its stall wait ends it.
    st.hooks.push({ match: (m) => m === 'PATCH' && stalls > 0, reply: (init) => { stalls--; return new Promise((resolve, reject) => { init.signal.addEventListener('abort', () => reject(new Error('aborted'))); }); } });
    const seen = [];
    const orig = st.fetch;
    st.fetch = async (u, i) => { if (i && i.method === 'PATCH') seen.push(st.active); return orig(u, i); };
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3, stallMs: 300, chunkBytes: MB });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    const after = seen.slice(3);   // the stalled round: the stalled slice and the two behind it
    assert.ok(after.slice(0, REGROW_AFTER).every((n) => n === 0), 'one at a time after the stall: ' + after.join());
    assert.ok(after.slice(REGROW_AFTER).some((n) => n > 0), 'back to the pipeline after the clean run: ' + after.join());
});

// The upload decides by speed it measures in real time, and on a busy CI runner one late timer is a dip in that speed. So what
// it settles at has to show in one of three runs.
async function inOneOfThree(go) {
    for (let i = 1; ; i++) { try { return await go(); } catch (err) { if (i === 3) throw err; } }
}

test('adaptive: from 3 it grows one at a time up to 6 while the rate keeps rising (a latency-bound path)', () => inOneOfThree(async () => {
    const KB = 1024;
    const { file, bytes } = makeFile(120 * 32 * KB);
    const st = pipeApi({ size: file.size, chunkBytes: 32 * KB, concurrentMs: 120 });
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3, maxParallel: 6, chunkBytes: 32 * KB, minChunk: 8 * KB });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.equal(st.maxActive, 6, 'grew to the cap');
    assert.equal(r.sleeps.length, 0);
}));

test('adaptive: when one more in flight does not raise the rate (bandwidth-bound), it steps back and stays', () => inOneOfThree(async () => {
    const KB = 1024;
    const { file, bytes } = makeFile(60 * 256 * KB);
    const st = pipeApi({ size: file.size, chunkBytes: 256 * KB });
    const seen = [];
    const orig = st.fetch;
    st.fetch = async (u, i) => { if (i && i.method === 'PATCH') seen.push(st.active); return orig(u, i); };
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3, maxParallel: 6, chunkBytes: 256 * KB, minChunk: 64 * KB });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(st.maxActive <= 4, 'one step tried at most: ' + st.maxActive);
    assert.ok(seen.slice(-12).every((n) => n <= 3), 'back at 3 for the rest: ' + seen.slice(-12).join());
}));

test('adaptive: a busy answer with several in flight takes one away', async () => {
    const { file, bytes } = makeFile(40 * MB);
    let n = 0;
    const st = pipeApi({ size: file.size, hooks: [{ match: (m) => m === 'PATCH' && ++n === 2, reply: async () => json(503, { paused: 'busy', retryAfter: 1 }, { 'Retry-After': '1' }) }] });
    const seen = [];
    const orig = st.fetch;
    st.fetch = async (u, i) => { if (i && i.method === 'PATCH') seen.push(st.active); return orig(u, i); };
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3 });
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(seen.slice(4).every((k) => k <= 1), 'two in flight after the busy: ' + seen.join());
});

test('adaptive: when the 5th stream at once is reset (Cloudflare), it settles at 4: at most 2 resets in a long run, faster than a fixed 3', () => inOneOfThree(async () => {
    const KB = 1024;
    const go = async (parallel, maxParallel) => {
        const { file, bytes } = makeFile(300 * 32 * KB);
        const st = pipeApi({ size: file.size, chunkBytes: 32 * KB, concurrentMs: 40 });
        let resets = 0;
        st.hooks.push({ match: (m, p, i, s) => m === 'PATCH' && s.active >= 4, reply: () => { resets++; return 'throw'; }, once: false });
        const t0 = Date.now();
        // Waits really happen (scaled 1/50), so a reset costs what it would: backoff, status, re-read.
        await run(st, file, { fetchFn: st.fetch, parallel, maxParallel, chunkBytes: 32 * KB, minChunk: 8 * KB, sleep: (ms) => new Promise((r) => setTimeout(r, ms / 50)) }).promise;
        assert.ok(st.received.equals(bytes));
        return { ms: Date.now() - t0, resets, max: st.maxActive };
    };
    const fixed = await go(3, 3);
    const adaptive = await go(3, 6);
    assert.equal(fixed.resets, 0);
    assert.ok(adaptive.resets >= 1 && adaptive.resets <= 2, `resets: ${adaptive.resets}`);
    assert.equal(adaptive.max, 4, 'settled at 4 in flight');
    assert.ok(adaptive.ms <= fixed.ms * 1.05, `adaptive ${adaptive.ms} ms vs fixed 3 ${fixed.ms} ms`);
}));

test('adaptive: a refusal right at the start (then a long wait) never counts that wait as throughput', async () => {
    const KB = 1024;
    const { file, bytes } = makeFile(80 * 32 * KB);
    const st = pipeApi({ size: file.size, chunkBytes: 32 * KB, concurrentMs: 40 });
    let n = 0;
    // The first PATCH: busy; every 5th stream at once is reset.
    st.hooks.push({ match: (m) => m === 'PATCH' && ++n === 1, reply: async () => json(503, { paused: 'busy', retryAfter: 1 }, { 'Retry-After': '1' }) });
    let resets = 0;
    st.hooks.push({ match: (m, p, i, s) => m === 'PATCH' && s.active >= 4, reply: () => { resets++; return 'throw'; }, once: false });
    let clock = 0;
    const r = run(st, file, { fetchFn: st.fetch, parallel: 3, maxParallel: 6, chunkBytes: 32 * KB, minChunk: 8 * KB,
        now: () => clock + Date.now(), onSleep: () => { clock += 3600 * 1000; } });   // each wait "lasts an hour"
    await r.promise;
    assert.ok(st.received.equals(bytes));
    assert.ok(resets <= 1, `resets: ${resets}`);
});

test('the page script loads as a module next to its core, uses the contract and guards localStorage', () => {
    const js = fs.readFileSync(path.join(ROOT, 'dashboard/public/js/vault-in.js'), 'utf8');
    const view = fs.readFileSync(path.join(ROOT, 'dashboard/views/vault-in.ejs'), 'utf8');
    assert.match(view, /<script type="module" src="\/js\/vault-in\.js"><\/script>/);
    assert.match(js, /from '\.\/vault-in-core\.js'/);
    for (const id of ['vin-config', 'vin-drop', 'vin-file', 'vin-resume', 'vin-resume-btn', 'vin-progress', 'vin-name', 'vin-bytes', 'vin-bar', 'vin-fill', 'vin-speed', 'vin-eta', 'vin-state', 'vin-files', 'vin-msg']) {
        assert.ok(js.includes("'" + id + "'"), id);
        assert.ok(view.includes('id="' + id + '"'), id + ' in view');
    }
    // every localStorage touch sits inside a try block (they are one-liners in the store wrapper)
    const touches = js.split(/\r?\n/).filter((l) => /localStorage\./.test(l));
    assert.ok(touches.length >= 3);
    for (const l of touches) assert.ok(l.includes('try {'), 'unguarded: ' + l.trim());
    assert.match(js, /crypto\.subtle\.digest\('SHA-256'/);
    assert.match(js, /textContent/);
    assert.ok(!/innerHTML/.test(js), 'file names are attacker-chosen text: never innerHTML');
    // the state copy comes from the page config, not from here
    assert.match(js, /copy\[/);
});

test('the client tests are in the CI list', () => {
    const list = fs.readFileSync(path.join(ROOT, 'tests/ci-list.txt'), 'utf8');
    assert.match(list, /^tests\/vault-in-client\.test\.js$/m);
});
