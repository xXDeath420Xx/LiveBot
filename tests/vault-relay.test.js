// Vault relay (core/vault-relay): the hand-off between the dashboard and the owner's PC receiver. DB-free: a real relay on
// an ephemeral 127.0.0.1 port, a fake store, the dashboard side through core/vault-relay/client.js and a fake receiver
// driven with fetch. Short injected timeouts keep the file fast.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { createVaultRelay, MAX_CHUNK_JOBS, MAX_UPLOAD_CHUNKS } from '../core/vault-relay/relay.js';
import { createRelayClient } from '../core/vault-relay/client.js';

const TOKEN = 'r'.repeat(48);
const MiB = 1024 * 1024;
const U1 = 'a'.repeat(32);
const U2 = 'b'.repeat(32);
const U3 = 'c'.repeat(32);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 2000) {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) throw new Error('condition not met'); await sleep(5); }
}
const NOW = Date.parse('2026-11-29T12:00:00Z');
const DAY = 86400000;
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function fakeStore(rows = {}) {
    const m = new Map();
    for (const [id, r] of Object.entries(rows)) {
        m.set(id, { upload_id: id, link_hash: 'f'.repeat(64), original_name: `${id.slice(0, 4)}.zip`, folder: 'Test 2026-11-29',
            size_bytes: 8 * MiB, received_bytes: 0, status: 'uploading', final_name: null, ...r });
    }
    const calls = [];
    return {
        rows: m, calls,
        async getInbound(id) { const r = m.get(id); return r ? { ...r } : null; },
        async setReceived(id, b, opts) {
            calls.push(['setReceived', id, b, ...(opts ? [opts] : [])]);
            const r = m.get(id);
            if (!r || r.status !== 'uploading') return false;
            if (opts && opts.from !== undefined && opts.from !== null && r.received_bytes !== opts.from) return false;
            r.received_bytes = Math.min(b, r.size_bytes);
            return true;
        },
        async markInboundDone(id, name) {
            calls.push(['markInboundDone', id, name]);
            const r = m.get(id);
            if (!r || r.status !== 'uploading') return false;
            Object.assign(r, { status: 'done', received_bytes: r.size_bytes, final_name: name });
            return true;
        },
        async staleInbound(days = 14) {
            calls.push(['staleInbound', days]);
            return [...m.values()].filter((r) => r.status === 'uploading' && r.updated_at && r.updated_at < NOW - days * DAY).map((r) => ({ ...r }));
        },
        async markAbandoned(id) {
            calls.push(['markAbandoned', id]);
            const r = m.get(id);
            if (!r || r.status !== 'uploading') return false;
            r.status = 'abandoned';
            return true;
        },
    };
}

async function setup({ rows = { [U1]: {} }, live = false, timeouts = {}, ownerLive = null, logger = null } = {}) {
    const store = fakeStore(rows);
    const events = [];
    const flags = { live };
    const relay = createVaultRelay({
        store, token: TOKEN, ownerLive: ownerLive || (async () => flags.live), onEvent: (e) => events.push(e), logger,
        timeouts: { fetchMs: 300, idleMs: 600, ackMs: 600, liveCacheMs: 0, liveCheckMs: 25, pollMaxMs: 2000, ...timeouts },
    });
    const server = relay.listen(0);
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const auth = { authorization: `Bearer ${TOKEN}` };
    const rx = {
        async hello(body) {
            const r = await fetch(`${base}/receiver/hello`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
            return { status: r.status, body: await r.json() };
        },
        async next(wait = 0, extra = '') {
            const r = await fetch(`${base}/receiver/next?wait=${wait}${extra}`, { headers: auth });
            return r.status === 204 ? null : r.json();
        },
        async body(jobId) {
            const r = await fetch(`${base}/receiver/body/${jobId}`, { headers: auth });
            return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
        },
        async ack(jobId, body) {
            const r = await fetch(`${base}/receiver/ack/${jobId}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
            return { status: r.status, body: await r.json() };
        },
    };
    const dash = createRelayClient({ port, token: TOKEN });
    const chunk = (id, buf, offset = 0, extra = {}) => dash.relayChunk(id, { offset, sha256: sha(buf), length: buf.length, stream: Readable.from([buf]), ...extra });
    return { relay, store, events, flags, base, auth, rx, dash, chunk, port, close: () => relay.close() };
}

test('chunk round trip: PUT 1 MiB at 0, the receiver takes it, fetches the bytes, acks; received_bytes advances once', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);   // the receiver is seen: online
        const data = crypto.randomBytes(MiB);
        const put = t.chunk(U1, data, 0);
        const job = await t.rx.next(2);
        assert.equal(job.type, 'chunk');
        assert.equal(job.uploadId, U1);
        assert.equal(job.offset, 0);
        assert.equal(job.length, MiB);
        assert.equal(job.sha256, sha(data));
        assert.equal(job.folder, 'Test 2026-11-29');
        assert.equal(job.name, 'aaaa.zip');
        const got = await t.rx.body(job.jobId);
        assert.equal(got.status, 200);
        assert.ok(got.buf.equals(data), 'bytes equal');
        const ack = await t.rx.ack(job.jobId, { ok: true, partLength: MiB });
        assert.equal(ack.status, 200);
        assert.equal(ack.body.truncateTo, undefined);
        const r = await put;
        assert.equal(r.status, 200);
        assert.equal(r.offset, MiB);
        assert.equal(t.store.rows.get(U1).received_bytes, MiB);
        assert.equal(t.events.filter((e) => e.type === 'inbound_started').length, 1);
        assert.equal(t.events[0].upload.upload_id, U1);

        // the second chunk does not fire inbound_started again
        const data2 = crypto.randomBytes(1000);
        const put2 = t.chunk(U1, data2, MiB);
        const job2 = await t.rx.next(2);
        assert.equal(job2.offset, MiB);
        assert.ok((await t.rx.body(job2.jobId)).buf.equals(data2));
        await t.rx.ack(job2.jobId, { ok: true, partLength: MiB + 1000 });
        assert.deepEqual(await put2, { status: 200, offset: MiB + 1000 });
        assert.equal(t.events.filter((e) => e.type === 'inbound_started').length, 1);
        assert.equal(t.relay.state().jobs, 0);
    } finally { t.close(); }
});

test('no receiver: PUT is answered 503 offline at once, nothing queued, store unchanged', async () => {
    const t = await setup({ timeouts: { fetchMs: 200 } });
    try {
        const t0 = Date.now();
        const r = await t.chunk(U1, crypto.randomBytes(1024), 0);
        assert.deepEqual(r, { status: 503, reason: 'offline' });
        assert.ok(Date.now() - t0 < 1000);
        assert.equal(t.relay.state().jobs, 0);
        assert.equal(t.store.calls.length, 0);
        const s = await t.dash.relayStatus();
        assert.equal(s.status, 200);
        assert.equal(s.online, false);
    } finally { t.close(); }
});

test('receiver seen but never fetches the body: 503 offline after fetchMs, store unchanged, job gone', async () => {
    const t = await setup({ timeouts: { fetchMs: 200 } });
    try {
        await t.rx.next(0);
        const t0 = Date.now();
        const r = await t.chunk(U1, crypto.randomBytes(4096), 0);
        assert.deepEqual(r, { status: 503, reason: 'offline' });
        assert.ok(Date.now() - t0 >= 150, 'waited for the fetch timeout');
        assert.equal(t.relay.state().jobs, 0);
        assert.equal(t.store.calls.length, 0);
        assert.equal(t.store.rows.get(U1).received_bytes, 0);
    } finally { t.close(); }
});

test('owner live: 503 live without queueing; live flipping during a pending chunk ends it 503 and the late ack is ignored', async () => {
    const t = await setup({ live: true });
    try {
        await t.rx.next(0);
        const r = await t.chunk(U1, crypto.randomBytes(1024), 0);
        assert.deepEqual(r, { status: 503, reason: 'live' });
        assert.equal(t.relay.state().jobs, 0);
        assert.equal(await t.rx.next(0), null, 'no job for the receiver');

        // Review Focus 5: the owner goes live mid-chunk.
        t.flags.live = false;
        const data = crypto.randomBytes(64 * 1024);
        const put = t.chunk(U1, data, 0);
        const job = await t.rx.next(2);
        assert.ok((await t.rx.body(job.jobId)).buf.equals(data));
        t.flags.live = true;
        assert.deepEqual(await put, { status: 503, reason: 'live' });
        const late = await t.rx.ack(job.jobId, { ok: true, partLength: data.length });
        assert.equal(late.status, 410);
        assert.equal(late.body.ignored, true);
        assert.equal(late.body.truncateTo, 0, 'the receiver is told to drop the bytes it wrote');
        assert.equal(t.store.rows.get(U1).received_bytes, 0);
        assert.equal(t.store.calls.length, 0);
        assert.equal(t.events.length, 0);
    } finally { t.close(); }
});

test('offset mismatch with the DB: 409 with the DB offset', async () => {
    const t = await setup({ rows: { [U1]: { received_bytes: 2 * MiB } } });
    try {
        await t.rx.next(0);
        const r = await t.chunk(U1, crypto.randomBytes(1024), 0);
        assert.deepEqual(r, { status: 409, offset: 2 * MiB });
        assert.equal(t.relay.state().jobs, 0);
    } finally { t.close(); }
});

test('ack with the wrong partLength: 502 write_failed, store unchanged', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const data = crypto.randomBytes(MiB);
        const put = t.chunk(U1, data, 0);
        const job = await t.rx.next(2);
        await t.rx.body(job.jobId);
        assert.equal((await t.rx.ack(job.jobId, { ok: true, partLength: MiB + 0.5 })).body.truncateTo, undefined, 'not a whole number: no truncate');
        assert.deepEqual(await put, { status: 502, reason: 'write_failed' });
        const put1 = t.chunk(U1, data, 0);
        const job1 = await t.rx.next(2);
        await t.rx.body(job1.jobId);
        const ack = await t.rx.ack(job1.jobId, { ok: true, partLength: MiB - 1 });
        assert.equal(ack.status, 200);
        assert.equal(ack.body.truncateTo, 0);
        assert.deepEqual(await put1, { status: 502, reason: 'write_failed' });
        assert.equal(t.store.rows.get(U1).received_bytes, 0);
        assert.equal(t.store.calls.length, 0);
        assert.equal(t.events.length, 0);
    } finally { t.close(); }
});

test('ok ack before the body was fetched is not trusted; a refusal with a shorter part drops the DB to the disk length', async () => {
    const t = await setup({ rows: { [U1]: { received_bytes: 2 * MiB } } });
    try {
        await t.rx.next(0);
        const put = t.chunk(U1, crypto.randomBytes(1024), 2 * MiB);
        const job = await t.rx.next(2);
        const ack = await t.rx.ack(job.jobId, { ok: true, partLength: 2 * MiB + 1024 });
        assert.equal(ack.status, 200);
        assert.deepEqual(await put, { status: 502, reason: 'write_failed' });
        assert.equal(t.store.rows.get(U1).received_bytes, 2 * MiB);

        const put2 = t.chunk(U1, crypto.randomBytes(1024), 2 * MiB);
        const job2 = await t.rx.next(2);
        await t.rx.ack(job2.jobId, { ok: false, code: 'offset', partLength: MiB });
        assert.deepEqual(await put2, { status: 409, offset: MiB });
        assert.equal(t.store.rows.get(U1).received_bytes, MiB);
    } finally { t.close(); }
});

test('hello reconciles (Review Focus 2): disk longer than the DB -> truncate; shorter -> the DB drops; reports are validated', async () => {
    const t = await setup({ rows: { [U1]: { received_bytes: 2 * MiB }, [U2]: { received_bytes: 2 * MiB }, [U3]: { status: 'abandoned' } } });
    try {
        const r = await t.rx.hello({ folderBytes: 1000, freeBytes: 5000, parts: [
            { uploadId: U1, length: 3 * MiB }, { uploadId: U2, length: MiB }, { uploadId: U3, length: 10 }, { uploadId: '../x', length: 5 },
        ] });
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.reconcile, [{ uploadId: U1, truncateTo: 2 * MiB }]);
        assert.equal(t.store.rows.get(U1).received_bytes, 2 * MiB, 'never raised to the disk length');
        assert.equal(t.store.rows.get(U2).received_bytes, MiB);
        // the abandoned upload's .part is queued for deletion
        const del = await t.rx.next(0);
        assert.equal(del.type, 'delete');
        assert.equal(del.uploadId, U3);
        assert.equal((await t.rx.ack(del.jobId, { ok: true, partLength: 0 })).status, 200);

        let s = await t.dash.relayStatus();
        assert.equal(s.online, true);
        assert.equal(s.live, false);
        assert.equal(s.folderBytes, 1000);
        assert.equal(s.freeBytes, 5000);
        assert.ok(s.reportedAt);

        // garbage never replaces a good report
        await t.rx.hello({ folderBytes: 'lots', freeBytes: -1, parts: [] });
        await t.rx.next(0, '&folderBytes=NaN&freeBytes=1e3');
        s = await t.dash.relayStatus();
        assert.equal(s.folderBytes, 1000);
        assert.equal(s.freeBytes, 5000);
        // a good refresh through next? does
        await t.rx.next(0, '&folderBytes=2000&freeBytes=4000');
        s = await t.dash.relayStatus();
        assert.equal(s.folderBytes, 2000);
        assert.equal(s.freeBytes, 4000);
    } finally { t.close(); }
});

test('limits: the same slice twice is busy, 8 chunks per upload and 12 overall (more: 503 busy), an overlap or a wild offset 409', async () => {
    assert.equal(MAX_UPLOAD_CHUNKS, 8);
    assert.equal(MAX_CHUNK_JOBS, 12);
    const GiB = 1024 * MiB;
    const t = await setup({ rows: { [U1]: { size_bytes: GiB }, [U2]: { size_bytes: GiB }, [U3]: { size_bytes: GiB } }, timeouts: { fetchMs: 250 } });
    try {
        await t.rx.next(0);
        const k = 1024;
        const a = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => t.chunk(U1, crypto.randomBytes(k), i * k));
        await until(() => t.relay.state().chunkJobs === 8);
        assert.deepEqual(await t.chunk(U1, crypto.randomBytes(k), 0), { status: 503, reason: 'busy' }, 'the same slice again');
        assert.deepEqual(await t.chunk(U1, crypto.randomBytes(k), 8 * k), { status: 503, reason: 'busy' }, 'a 9th for one upload');
        const b = [0, 1, 2, 3].map((i) => t.chunk(U2, crypto.randomBytes(k), i * k));
        await until(() => t.relay.state().chunkJobs === 12);
        assert.deepEqual(await t.chunk(U3, crypto.randomBytes(k), 0), { status: 503, reason: 'busy' }, 'a 13th overall');
        // Never taken: the first of each upload ends offline, the ones behind it 409 at the upload's offset.
        assert.deepEqual(await Promise.all(a), [{ status: 503, reason: 'offline' }, ...Array(7).fill({ status: 409, offset: 0 })]);
        assert.deepEqual(await Promise.all(b), [{ status: 503, reason: 'offline' }, ...Array(3).fill({ status: 409, offset: 0 })]);
        assert.equal(t.relay.state().jobs, 0);

        const first = t.chunk(U1, crypto.randomBytes(2 * k), 0);
        await until(() => t.relay.state().chunkJobs === 1);
        assert.deepEqual(await t.chunk(U1, crypto.randomBytes(k), k), { status: 409, offset: 0 }, 'overlaps the pending one');
        assert.deepEqual(await t.chunk(U1, crypto.randomBytes(k), 8 * 64 * MiB), { status: 409, offset: 0 }, 'too far ahead');
        assert.deepEqual(await first, { status: 503, reason: 'offline' });
        assert.equal(t.store.calls.length, 0);
    } finally { t.close(); }
});

test('a pipelined upload: 3 chunks in flight go out in offset order, their bodies come at once, acks in order; each lands from exactly its offset', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const parts = [0, 1, 2].map(() => crypto.randomBytes(MiB));
        const puts = parts.map((d, i) => t.chunk(U1, d, i * MiB));
        await until(() => t.relay.state().queued === 3);
        const jobs = [await t.rx.next(0), await t.rx.next(0), await t.rx.next(0)];
        assert.deepEqual(jobs.map((j) => j.offset), [0, MiB, 2 * MiB]);
        const bodies = await Promise.all(jobs.map((j) => t.rx.body(j.jobId)));
        bodies.forEach((b, i) => assert.ok(b.status === 200 && b.buf.equals(parts[i]), `body ${i}`));
        for (let i = 0; i < 3; i++) assert.equal((await t.rx.ack(jobs[i].jobId, { ok: true, partLength: (i + 1) * MiB })).status, 200);
        assert.deepEqual(await Promise.all(puts), [1, 2, 3].map((n) => ({ status: 200, offset: n * MiB })));
        assert.equal(t.store.rows.get(U1).received_bytes, 3 * MiB);
        assert.deepEqual(t.store.calls, [
            ['setReceived', U1, MiB, { from: 0 }], ['setReceived', U1, 2 * MiB, { from: MiB }], ['setReceived', U1, 3 * MiB, { from: 2 * MiB }],
        ]);
        assert.equal(t.events.filter((e) => e.type === 'inbound_started').length, 1);
        assert.equal(t.relay.state().jobs, 0);
    } finally { t.close(); }
});

test('a chunk that arrives before the one in front of it waits parked, goes out in order once the gap fills; a gap never filled ends 409', async () => {
    const t = await setup({ timeouts: { fetchMs: 300 } });
    try {
        await t.rx.next(0);
        const a = crypto.randomBytes(MiB), b = crypto.randomBytes(MiB);
        const putB = t.chunk(U1, b, MiB);
        await until(() => t.relay.state().jobs === 1);
        assert.equal(t.relay.state().queued, 0, 'parked: not handed to the receiver');
        assert.equal(await t.rx.next(0), null);
        const putA = t.chunk(U1, a, 0);
        const j1 = await t.rx.next(2);
        const j2 = await t.rx.next(2);
        assert.deepEqual([j1.offset, j2.offset], [0, MiB]);
        assert.ok((await t.rx.body(j1.jobId)).buf.equals(a));
        assert.ok((await t.rx.body(j2.jobId)).buf.equals(b));
        assert.equal((await t.rx.ack(j1.jobId, { ok: true, partLength: MiB })).status, 200);
        assert.equal((await t.rx.ack(j2.jobId, { ok: true, partLength: 2 * MiB })).status, 200);
        assert.deepEqual([await putA, await putB], [{ status: 200, offset: MiB }, { status: 200, offset: 2 * MiB }]);

        const putC = t.chunk(U1, crypto.randomBytes(1024), 3 * MiB);   // the slice at 2 MiB never comes
        assert.deepEqual(await putC, { status: 409, offset: 2 * MiB });
        assert.equal(t.relay.state().jobs, 0);
        assert.equal(t.store.rows.get(U1).received_bytes, 2 * MiB);
    } finally { t.close(); }
});

test('acks go in offset order: an ok ack for a later chunk ends it and those behind (409, cut back to the chain start); the first still decides', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const parts = [0, 1, 2].map(() => crypto.randomBytes(MiB));
        const puts = parts.map((d, i) => t.chunk(U1, d, i * MiB));
        await until(() => t.relay.state().queued === 3);
        const jobs = [await t.rx.next(0), await t.rx.next(0), await t.rx.next(0)];
        await Promise.all(jobs.map((j) => t.rx.body(j.jobId)));
        const early = await t.rx.ack(jobs[1].jobId, { ok: true, partLength: 2 * MiB });
        assert.equal(early.status, 409, 'not the next chunk');
        assert.equal(early.body.truncateTo, 0, 'the .part goes back to the chain start');
        assert.equal(t.relay.state().jobs, 1, 'it and the one behind it ended; the first is still there');
        const bad = await t.rx.ack(jobs[0].jobId, { ok: false, code: 'hash_mismatch', partLength: 0 });
        assert.equal(bad.status, 200);
        assert.deepEqual(await Promise.all(puts), [{ status: 502, reason: 'write_failed' }, { status: 502, reason: 'write_failed' }, { status: 409, offset: 0 }]);
        const late = await t.rx.ack(jobs[2].jobId, { ok: true, partLength: 3 * MiB });
        assert.equal(late.status, 410);
        assert.equal(late.body.ignored, true);
        assert.equal(late.body.truncateTo, 0, 'bytes past the confirmed offset are cut back');
        assert.equal(t.store.rows.get(U1).received_bytes, 0);
        assert.equal(t.store.calls.length, 0);
        assert.equal(t.relay.state().jobs, 0);
    } finally { t.close(); }
});

// The DB read of a PUT that started before the previous chunk's ack landed returns the old received_bytes. The chain
// for that upload is empty by then (the last chunk finished), so without the remembered end a new chain would start there.
function staleOnce(t, id, staleBytes) {
    const real = t.store.getInbound.bind(t.store);
    let armed = true;
    t.store.getInbound = async (u) => {
        const r = await real(u);
        if (armed && u === id && r) { armed = false; return { ...r, received_bytes: staleBytes }; }
        return r;
    };
}

test('race: a resend of a landed slice whose DB read is stale is refused 409 at the real offset, never handed to the PC', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const a = crypto.randomBytes(MiB);
        const put = t.chunk(U1, a, 0);
        const j = await t.rx.next(2);
        await t.rx.body(j.jobId);
        assert.equal((await t.rx.ack(j.jobId, { ok: true, partLength: MiB })).status, 200);
        assert.deepEqual(await put, { status: 200, offset: MiB });
        staleOnce(t, U1, 0);   // the resend's read raced the ack
        assert.deepEqual(await t.chunk(U1, a, 0), { status: 409, offset: MiB });
        assert.equal(await t.rx.next(0), null, 'nothing was handed to the PC');
        assert.equal(t.store.rows.get(U1).received_bytes, MiB);
    } finally { t.close(); }
});

test('race: the next slice whose DB read is stale goes out at once (not parked), and lands', async () => {
    const t = await setup({ timeouts: { fetchMs: 300 } });
    try {
        await t.rx.next(0);
        const a = crypto.randomBytes(MiB), b = crypto.randomBytes(MiB);
        const pa = t.chunk(U1, a, 0);
        const ja = await t.rx.next(2);
        await t.rx.body(ja.jobId);
        await t.rx.ack(ja.jobId, { ok: true, partLength: MiB });
        assert.deepEqual(await pa, { status: 200, offset: MiB });
        staleOnce(t, U1, 0);
        const pb = t.chunk(U1, b, MiB);
        const jb = await t.rx.next(2);
        assert.ok(jb && jb.offset === MiB, 'handed out, not parked');
        await t.rx.body(jb.jobId);
        assert.equal((await t.rx.ack(jb.jobId, { ok: true, partLength: 2 * MiB })).status, 200);
        assert.deepEqual(await pb, { status: 200, offset: 2 * MiB });
    } finally { t.close(); }
});

test('a refusal never cuts below the DB: truncateTo comes from a fresh read, only when the .part is longer than it', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const put = t.chunk(U1, crypto.randomBytes(1024), 0);
        const job = await t.rx.next(2);
        t.store.rows.get(U1).received_bytes = MiB;   // the DB moved past this job meanwhile (the race above, before the fix)
        const r = await t.rx.ack(job.jobId, { ok: false, code: 'offset_mismatch', partLength: MiB });
        assert.deepEqual(r, { status: 200, body: { ok: true } }, 'no truncateTo: the .part is exactly what the DB confirms');
        assert.deepEqual(await put, { status: 502, reason: 'write_failed' });
        const put2 = t.chunk(U1, crypto.randomBytes(1024), MiB);
        const job2 = await t.rx.next(2);
        const r2 = await t.rx.ack(job2.jobId, { ok: false, code: 'offset_mismatch', partLength: MiB + 5 });
        assert.deepEqual(r2.body, { ok: true, truncateTo: MiB }, 'a longer .part goes back to the DB, not below');
        assert.deepEqual(await put2, { status: 502, reason: 'write_failed' });
    } finally { t.close(); }
});

test('a refused chunk behind the first ends only itself and the ones behind it; the first still lands', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const parts = [0, 1, 2].map(() => crypto.randomBytes(MiB));
        const puts = parts.map((d, i) => t.chunk(U1, d, i * MiB));
        await until(() => t.relay.state().queued === 3);
        const jobs = [await t.rx.next(0), await t.rx.next(0), await t.rx.next(0)];
        await t.rx.body(jobs[0].jobId);
        assert.equal((await t.rx.ack(jobs[1].jobId, { ok: false, code: 'disk_full', partLength: 0 })).status, 200);
        assert.equal((await t.rx.ack(jobs[0].jobId, { ok: true, partLength: MiB })).status, 200);
        assert.deepEqual(await Promise.all(puts), [{ status: 200, offset: MiB }, { status: 502, reason: 'write_failed' }, { status: 409, offset: 0 }]);
        assert.equal(t.store.rows.get(U1).received_bytes, MiB);
    } finally { t.close(); }
});

test('received_bytes moved under a chunk (the compare-and-set fails): write_failed, the receiver is cut back to the DB', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const data = crypto.randomBytes(1024);
        const put = t.chunk(U1, data, 0);
        const job = await t.rx.next(2);
        await t.rx.body(job.jobId);
        t.store.rows.get(U1).received_bytes = 7;   // as if something else had moved it meanwhile
        const ack = await t.rx.ack(job.jobId, { ok: true, partLength: 1024 });
        assert.deepEqual(ack, { status: 200, body: { ok: true, truncateTo: 7 } }, 'back to what the DB holds now, never below it');
        assert.deepEqual(await put, { status: 502, reason: 'write_failed' });
        assert.equal(t.store.rows.get(U1).received_bytes, 7);
    } finally { t.close(); }
});

test('a queued chunk outlives fetchMs while the chunk in front of it keeps moving bytes, then goes out', async () => {
    // Timeouts with room for a loaded CI runner (2026-12-21: at 250 ms the queued chunk ran out between the ack and
    // the next poll); the body still takes well over fetchMs.
    const t = await setup({ timeouts: { fetchMs: 600, idleMs: 1200, ackMs: 1200 } });
    try {
        await t.rx.next(0);
        const a = crypto.randomBytes(12 * 4096), b = crypto.randomBytes(4096);
        const { src } = dribble(a, 4096, 120);   // ~1.4 s of body, far more than fetchMs
        const putA = t.dash.relayChunk(U1, { offset: 0, sha256: sha(a), length: a.length, stream: src });
        const j1 = await t.rx.next(2);
        const putB = t.chunk(U1, b, a.length);
        await until(() => t.relay.state().queued === 1);
        assert.ok((await t.rx.body(j1.jobId)).buf.equals(a));
        assert.equal(t.relay.state().jobs, 2, 'the queued one is still there after the slow body');
        assert.equal((await t.rx.ack(j1.jobId, { ok: true, partLength: a.length })).status, 200);
        const j2 = await t.rx.next(2);
        assert.equal(j2.offset, a.length);
        assert.ok((await t.rx.body(j2.jobId)).buf.equals(b));
        assert.equal((await t.rx.ack(j2.jobId, { ok: true, partLength: a.length + b.length })).status, 200);
        assert.deepEqual([await putA, await putB], [{ status: 200, offset: a.length }, { status: 200, offset: a.length + b.length }]);
    } finally { t.close(); }
});

test('a queued chunk waits out the write and ack of the chunk in front of it, however long the receiver takes', async () => {
    // 2026-12-21: the queued chunk's wait only stayed alive while the front chunk's body moved bytes, so a receiver slow
    // to ack (a big part on a busy disk; a loaded CI runner) left it to run out as offline right behind a healthy chunk.
    const t = await setup({ timeouts: { fetchMs: 400, idleMs: 5000, ackMs: 5000 } });
    try {
        await t.rx.next(0);
        const a = crypto.randomBytes(4096), b = crypto.randomBytes(4096);
        const putA = t.chunk(U1, a, 0);
        const j1 = await t.rx.next(2);
        const putB = t.chunk(U1, b, a.length);
        await until(() => t.relay.state().queued === 1);
        assert.ok((await t.rx.body(j1.jobId)).buf.equals(a));
        await new Promise((r) => setTimeout(r, 1300));   // over three fetchMs with no byte moving: the receiver is writing
        assert.equal(t.relay.state().jobs, 2, 'the queued one is still there while the one in front is written');
        assert.equal((await t.rx.ack(j1.jobId, { ok: true, partLength: a.length })).status, 200);
        const j2 = await t.rx.next(2);
        assert.equal(j2?.offset, a.length, 'handed out once the one in front landed');
        assert.ok((await t.rx.body(j2.jobId)).buf.equals(b));
        assert.equal((await t.rx.ack(j2.jobId, { ok: true, partLength: a.length + b.length })).status, 200);
        assert.deepEqual([await putA, await putB], [{ status: 200, offset: a.length }, { status: 200, offset: a.length + b.length }]);
    } finally { t.close(); }
});

test('hello lowering received_bytes ends the chunks still waiting for that upload, 409 at the disk length', async () => {
    const t = await setup({ rows: { [U1]: { received_bytes: 2 * MiB } } });
    try {
        await t.rx.next(0);
        const puts = [2, 3].map((n) => t.chunk(U1, crypto.randomBytes(MiB), n * MiB));
        await until(() => t.relay.state().queued === 2);
        const r = await t.rx.hello({ folderBytes: 0, freeBytes: 1e12, parts: [{ uploadId: U1, length: MiB }] });
        assert.equal(r.status, 200);
        assert.deepEqual(await Promise.all(puts), [{ status: 409, offset: MiB }, { status: 409, offset: MiB }]);
        assert.equal(t.store.rows.get(U1).received_bytes, MiB);
        assert.equal(t.relay.state().jobs, 0);
    } finally { t.close(); }
});

test('abandon ends every pending chunk of the upload 404', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const puts = [0, 1, 2].map((n) => t.chunk(U1, crypto.randomBytes(1024), n * 1024));
        await until(() => t.relay.state().queued === 3);
        assert.equal((await t.dash.relayAbandon(U1)).status, 202);
        assert.deepEqual(await Promise.all(puts), Array(3).fill({ status: 404, reason: 'unknown_upload' }));
    } finally { t.close(); }
});

test('aborts: the receiver dropping the body fetch ends the PUT 503; the dashboard dropping its request frees the job', async () => {
    const t = await setup({ rows: { [U1]: { size_bytes: 64 * MiB } } });
    try {
        await t.rx.next(0);
        // receiver aborts mid-body
        const data = crypto.randomBytes(24 * MiB);   // more than loopback socket buffers hold
        const put = t.chunk(U1, data, 0);
        const job = await t.rx.next(2);
        const ac = new AbortController();
        const r = await fetch(`${t.base}/receiver/body/${job.jobId}`, { headers: t.auth, signal: ac.signal });
        const reader = r.body.getReader();
        await reader.read();
        ac.abort();
        assert.deepEqual(await put, { status: 503, reason: 'offline' });
        assert.equal(t.store.rows.get(U1).received_bytes, 0);
        assert.equal((await t.rx.ack(job.jobId, { ok: true, partLength: data.length })).status, 410);

        // dashboard aborts while its body waits for the receiver
        const src = new Readable({ read() {} });
        src.push(crypto.randomBytes(1024));
        const put2 = t.dash.relayChunk(U1, { offset: 0, length: 2048, stream: src });
        const job2 = await t.rx.next(2);
        src.destroy(new Error('sender went away'));
        assert.deepEqual(await put2, { status: 503, reason: 'offline' });
        // Freed once the relay sees the dropped request; on a busy runner that takes longer than a fixed sleep.
        await until(() => t.relay.state().jobs === 0);
        const late = await t.rx.ack(job2.jobId, { ok: true, partLength: 2048 });
        assert.equal(late.status, 410);
        assert.equal(t.store.rows.get(U1).received_bytes, 0);
        assert.equal(t.store.calls.length, 0);
    } finally { t.close(); }
});

// A sender body that arrives a piece at a time (a slow uplink: nginx and cf-edge do not buffer it).
function dribble(data, piece, everyMs, { stopAfter = Infinity } = {}) {
    const src = new Readable({ read() {} });
    let i = 0;
    const tick = setInterval(() => {
        if (i >= stopAfter) { clearInterval(tick); return; }   // goes quiet: no more bytes, never the end
        const part = data.subarray(i * piece, (i + 1) * piece);
        if (!part.length) { clearInterval(tick); src.push(null); return; }
        src.push(part);
        i++;
    }, everyMs);
    return { src, stop: () => { clearInterval(tick); src.destroy(); } };
}

test('a slow sender is never cut off: a body that dribbles in for longer than ackMs completes while bytes keep coming', async () => {
    const t = await setup({ timeouts: { idleMs: 250, ackMs: 300 } });
    try {
        await t.rx.next(0);
        const data = crypto.randomBytes(12 * 4096);
        const { src } = dribble(data, 4096, 60);   // one piece every 60 ms: ~800 ms in all
        const t0 = Date.now();
        const put = t.dash.relayChunk(U1, { offset: 0, sha256: sha(data), length: data.length, stream: src });
        const job = await t.rx.next(2);
        const got = await t.rx.body(job.jobId);
        assert.ok(got.buf.equals(data), 'bytes equal');
        assert.ok(Date.now() - t0 > 600, `the body took ${Date.now() - t0} ms, longer than ackMs and idleMs`);
        await sleep(100);   // the receiver flushes; ackMs counts from the last byte
        assert.equal((await t.rx.ack(job.jobId, { ok: true, partLength: data.length })).status, 200);
        assert.deepEqual(await put, { status: 200, offset: data.length });
        assert.equal(t.store.rows.get(U1).received_bytes, data.length);
    } finally { t.close(); }
});

test('a sender that goes quiet mid-body: 503 offline as soon as no byte has come for idleMs, nothing advances', async () => {
    const t = await setup({ timeouts: { idleMs: 200, ackMs: 5000 } });
    let stop = () => {};
    try {
        await t.rx.next(0);
        const data = crypto.randomBytes(16 * 4096);
        const d = dribble(data, 4096, 20, { stopAfter: 3 });
        stop = d.stop;
        const dash = createRelayClient({ port: t.port, token: TOKEN, timeoutMs: 5000 });
        const t0 = Date.now();
        const put = dash.relayChunk(U1, { offset: 0, sha256: sha(data), length: data.length, stream: d.src });
        const job = await t.rx.next(2);
        const body = t.rx.body(job.jobId).catch(() => null);
        assert.deepEqual(await put, { status: 503, reason: 'offline' });
        const ms = Date.now() - t0;
        assert.ok(ms >= 150 && ms < 1500, `answered in ${ms} ms (idleMs 200), not at ackMs or the client's timeout`);
        await body;
        assert.equal(t.store.rows.get(U1).received_bytes, 0);
        assert.deepEqual(t.relay.state().inflight, []);
        assert.equal((await t.rx.ack(job.jobId, { ok: true, partLength: data.length })).status, 410, 'a late ack is ignored');
    } finally { stop(); t.close(); }
});

// A source that counts the bytes the client pulls from it (the sender's request body in production).
function countingSource(total, piece = 64 * 1024) {
    let pulled = 0;
    const src = new Readable({
        read() {
            if (pulled >= total) { this.push(null); return; }
            const n = Math.min(piece, total - pulled);
            pulled += n;
            this.push(Buffer.alloc(n, 7));
        },
    });
    return { src, pulled: () => pulled };
}

test('the receiver refuses a big chunk before fetching it: the client returns the relay answer, and no body was sent', async () => {
    const t = await setup({ rows: { [U1]: { size_bytes: 64 * MiB, received_bytes: 4096 } } });
    try {
        await t.rx.next(0);
        for (const [partLength, want] of [[0, { status: 409, offset: 0 }], [4096, { status: 502, reason: 'write_failed' }]]) {
            t.store.rows.get(U1).received_bytes = 4096;
            const { src, pulled } = countingSource(8 * MiB);
            const put = t.dash.relayChunk(U1, { offset: 4096, length: 8 * MiB, stream: src });
            const job = await t.rx.next(2);
            const ack = await t.rx.ack(job.jobId, { ok: false, code: 'offset_mismatch', partLength });
            assert.equal(ack.status, 200);
            assert.deepEqual(await put, want);
            assert.equal(pulled(), 0, 'the body stays with the sender until the receiver asks for it');
        }
        assert.equal(t.store.rows.get(U1).received_bytes, 4096);
        // and a normal chunk still flows once the receiver fetches it
        const data = crypto.randomBytes(3 * MiB);
        const put = t.chunk(U1, data, 4096);
        const job = await t.rx.next(2);
        assert.ok((await t.rx.body(job.jobId)).buf.equals(data));
        await t.rx.ack(job.jobId, { ok: true, partLength: 4096 + data.length });
        assert.deepEqual(await put, { status: 200, offset: 4096 + data.length });
    } finally { t.close(); }
});

test('a client without Expect: an early answer waits until its body has drained, so the answer is never reset away', async () => {
    const t = await setup({ rows: { [U1]: { size_bytes: 64 * MiB, received_bytes: 4096 } } });
    try {
        await t.rx.next(0);
        const http = await import('node:http');
        const size = 4 * MiB;
        const r = await new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: t.port, method: 'PUT', path: `/relay/chunk/${U1}`, agent: false,
                headers: { authorization: `Bearer ${TOKEN}`, 'content-length': String(size), 'x-offset': '0' } }, (res) => {
                const bufs = [];
                res.on('data', (b) => bufs.push(b));
                res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(bufs).toString()) }));
            });
            req.on('error', reject);
            req.end(Buffer.alloc(size));
        });
        assert.deepEqual(r, { status: 409, body: { offset: 4096 } });
    } finally { t.close(); }
});

// A receiver that starts the body fetch, reads one piece and then stalls (keeps the connection, reads no more).
async function stalledFetch(t, jobId) {
    const ac = new AbortController();
    const r = await fetch(`${t.base}/receiver/body/${jobId}`, { headers: t.auth, signal: ac.signal });
    const reader = r.body.getReader();
    await reader.read();
    return () => { try { ac.abort(); } catch { /* done */ } };
}

test('a job ended while the receiver is mid-fetch still answers the dashboard at once (live, abandon, hello, ack timeout)', async () => {
    const cases = [
        ['owner goes live', (t) => { t.flags.live = true; }, { status: 503, reason: 'live' }],
        ['upload abandoned', (t) => t.dash.relayAbandon(U1), { status: 404, reason: 'unknown_upload' }],
        ['a new receiver session', (t) => t.rx.hello({ parts: [] }), { status: 503, reason: 'offline' }],
        ['the receiver stops reading (idle)', () => {}, { status: 503, reason: 'offline' }],
    ];
    for (const [label, trigger, want] of cases) {
        const t = await setup({ rows: { [U1]: { size_bytes: 64 * MiB } } });
        let stop = () => {};
        try {
            await t.rx.next(0);
            const dash = createRelayClient({ port: t.port, token: TOKEN, timeoutMs: 5000 });
            const put = dash.relayChunk(U1, { offset: 0, length: 8 * MiB, stream: Readable.from([Buffer.alloc(8 * MiB, 3)]) });
            const job = await t.rx.next(2);
            stop = await stalledFetch(t, job.jobId);
            const t0 = Date.now();
            await trigger(t);
            assert.deepEqual(await put, want, label);
            assert.ok(Date.now() - t0 < 2500, `${label}: answered in ${Date.now() - t0} ms, not at the client's 5 s timeout`);
            assert.equal(t.store.rows.get(U1).received_bytes, 0, label);
            assert.deepEqual(t.relay.state().inflight, [], label);   // (abandon leaves its delete job queued, as it should)
        } finally { stop(); t.close(); }
    }
});

test('a client without Expect refused before its length is checked (411, 413) is answered at once, its body never read', async () => {
    const t = await setup({ rows: { [U1]: { size_bytes: 64 * MiB } } });
    try {
        await t.rx.next(0);
        const http = await import('node:http');
        const ask = (headers) => new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port: t.port, method: 'PUT', path: `/relay/chunk/${U1}`, agent: false,
                headers: { authorization: `Bearer ${TOKEN}`, 'x-offset': '0', ...headers } }, (res) => {
                const bufs = [];
                res.on('data', (b) => bufs.push(b));
                res.on('end', () => { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(bufs).toString()) }); req.destroy(); });
            });
            req.on('error', reject);
            req.flushHeaders();   // headers only: the body would be huge or endless, and it never comes
        });
        const t0 = Date.now();
        assert.deepEqual(await ask({ 'transfer-encoding': 'chunked' }), { status: 411, body: { reason: 'length_required' } });
        assert.deepEqual(await ask({ 'content-length': String(1024 * MiB) }), { status: 413, body: { reason: 'too_large' } });
        assert.deepEqual(await ask({ 'content-length': String(MiB), 'x-offset': 'x' }), { status: 400, body: { reason: 'bad_offset' } });
        assert.ok(Date.now() - t0 < 1500, `answered in ${Date.now() - t0} ms`);
        assert.equal(t.relay.state().jobs, 0);
    } finally { t.close(); }
});

test('finalize: 409 until complete; the receiver renames and acks -> done, inbound_done; a repeat answers the same name', async () => {
    const t = await setup({ rows: { [U1]: { size_bytes: 1000, received_bytes: 400 } } });
    try {
        await t.rx.next(0);
        assert.deepEqual(await t.dash.relayFinalize(U1), { status: 409, offset: 400 });
        t.store.rows.get(U1).received_bytes = 1000;
        const fin = t.dash.relayFinalize(U1);
        const job = await t.rx.next(2);
        assert.equal(job.type, 'finalize');
        assert.equal(job.size, 1000);
        assert.equal((await t.rx.ack(job.jobId, { ok: true, partLength: 1000, finalName: 'aaaa (2).zip' })).status, 200);
        assert.deepEqual(await fin, { status: 200, finalName: 'aaaa (2).zip', recorded: true }, 'the dashboard writes the audit row');
        assert.equal(t.store.rows.get(U1).status, 'done');
        const done = t.events.filter((e) => e.type === 'inbound_done');
        assert.equal(done.length, 1);
        assert.equal(done[0].upload.final_name, 'aaaa (2).zip');
        assert.equal(done[0].late, false);
        assert.deepEqual(await t.dash.relayFinalize(U1), { status: 200, finalName: 'aaaa (2).zip' }, 'a repeat is not recorded again');
    } finally { t.close(); }
});

test('a late finalize ack still marks done, and its event says late so the audit row is written by the relay side', async () => {
    const t = await setup({ rows: { [U1]: { size_bytes: 1000, received_bytes: 1000 } }, timeouts: { ackMs: 150 } });
    try {
        await t.rx.next(0);
        const fin = t.dash.relayFinalize(U1);
        const job = await t.rx.next(2);
        assert.deepEqual(await fin, { status: 503, reason: 'offline' }, 'the ack did not come in time');
        const late = await t.rx.ack(job.jobId, { ok: true, partLength: 1000, finalName: 'aaaa.zip' });
        assert.deepEqual([late.status, late.body], [410, { ignored: false, done: true }]);
        const done = t.events.filter((e) => e.type === 'inbound_done');
        assert.deepEqual([done.length, done[0].late], [1, true]);
        assert.deepEqual(await t.dash.relayFinalize(U1), { status: 200, finalName: 'aaaa.zip' }, 'the retry: done, not recorded by the dashboard');
    } finally { t.close(); }
});

test('a refused finalize whose .part is short lowers received_bytes (409 offset), so complete does not loop', async () => {
    const t = await setup({ rows: { [U1]: { size_bytes: 1000, received_bytes: 1000 } } });
    try {
        await t.rx.next(0);
        const fin = t.dash.relayFinalize(U1);
        const job = await t.rx.next(2);
        assert.equal((await t.rx.ack(job.jobId, { ok: false, code: 'size_mismatch', partLength: 400 })).status, 200);
        assert.deepEqual(await fin, { status: 409, offset: 400 });
        assert.equal(t.store.rows.get(U1).received_bytes, 400);
        assert.deepEqual(await t.dash.relayFinalize(U1), { status: 409, offset: 400 }, 'complete now sends the sender back to 400');
        // no length, or a full-length refusal (rename failed): nothing to lower, retry
        t.store.rows.get(U1).received_bytes = 1000;
        for (const ack of [{ ok: false, code: 'receiver_error' }, { ok: false, code: 'rename_failed', partLength: 1000 }]) {
            const f = t.dash.relayFinalize(U1);
            const j = await t.rx.next(2);
            await t.rx.ack(j.jobId, ack);
            assert.deepEqual(await f, { status: 502, reason: 'write_failed' }, JSON.stringify(ack));
            assert.equal(t.store.rows.get(U1).received_bytes, 1000);
        }
    } finally { t.close(); }
});

test('a second ack while the first is still being recorded is refused (409); the chunk advances once', async () => {
    const t = await setup();
    try {
        await t.rx.next(0);
        const real = t.store.setReceived.bind(t.store);
        let release;
        const gate = new Promise((r) => { release = r; });
        t.store.setReceived = async (id, b) => { await gate; return real(id, b); };
        const data = crypto.randomBytes(1024);
        const put = t.chunk(U1, data, 0);
        const job = await t.rx.next(2);
        await t.rx.body(job.jobId);
        const first = t.rx.ack(job.jobId, { ok: true, partLength: 1024 });
        await sleep(30);
        const second = await t.rx.ack(job.jobId, { ok: true, partLength: 1024 });
        assert.equal(second.status, 409);
        release();
        assert.equal((await first).status, 200);
        assert.deepEqual(await put, { status: 200, offset: 1024 });
        assert.equal(t.store.calls.filter((c) => c[0] === 'setReceived').length, 1);
    } finally { t.close(); }
});

test('an ownerLive() that hangs counts as live after liveQueryMs (fail safe), logged once until it answers', async () => {
    const warns = [];
    const answer = { hang: true };
    const t = await setup({
        ownerLive: () => (answer.hang ? new Promise(() => {}) : Promise.resolve(false)),
        logger: { warn: (m) => warns.push(m), info: () => {} },
        timeouts: { liveQueryMs: 100 },
    });
    try {
        await t.rx.next(0);
        for (let i = 0; i < 2; i++) {
            const t0 = Date.now();
            assert.deepEqual(await t.chunk(U1, crypto.randomBytes(16), 0), { status: 503, reason: 'live' });
            assert.ok(Date.now() - t0 < 1000, `answered in ${Date.now() - t0} ms`);
        }
        assert.equal(warns.filter((m) => /did not answer within 100 ms/.test(m)).length, 1, warns.join('\n'));
        answer.hang = false;
        assert.equal((await t.dash.relayStatus()).live, false, 'an answer ends it');
        answer.hang = true;
        await t.dash.relayStatus();
        assert.equal(warns.filter((m) => /did not answer/.test(m)).length, 2, 'a new outage is logged again');
    } finally { t.close(); }
});

test('abandon marks the upload and queues one delete job even with the receiver offline', async () => {
    const t = await setup();
    try {
        const r = await t.dash.relayAbandon(U1);
        assert.equal(r.status, 202);
        await t.dash.relayAbandon(U1);
        assert.equal(t.store.rows.get(U1).status, 'abandoned');
        const job = await t.rx.next(0);
        assert.equal(job.type, 'delete');
        assert.equal(job.uploadId, U1);
        assert.equal(await t.rx.next(0), null, 'only one delete job');
        await t.rx.ack(job.jobId, { ok: true, partLength: 0 });
        assert.equal(t.relay.state().jobs, 0);
    } finally { t.close(); }
});

test('missing or wrong bearer -> 401 on every route; the client without a token answers offline', async () => {
    const t = await setup();
    try {
        const routes = [
            ['POST', '/receiver/hello'], ['GET', '/receiver/next?wait=0'], ['GET', `/receiver/body/${'0'.repeat(32)}`],
            ['POST', `/receiver/ack/${'0'.repeat(32)}`], ['GET', '/relay/status'], ['PUT', `/relay/chunk/${U1}`],
            ['POST', `/relay/finalize/${U1}`], ['POST', `/relay/abandon/${U1}`], ['GET', '/nope'],
        ];
        for (const [method, p] of routes) {
            for (const headers of [{}, { authorization: `Bearer ${'x'.repeat(48)}` }, { authorization: TOKEN }]) {
                const r = await fetch(`${t.base}${p}`, { method, headers, body: method === 'GET' ? undefined : '' });
                assert.equal(r.status, 401, `${method} ${p} ${JSON.stringify(headers)}`);
            }
        }
        assert.equal(t.store.rows.get(U1).status, 'uploading');
        const off = createRelayClient({ port: t.port, token: '' });
        assert.deepEqual(await off.relayStatus(), { status: 503, reason: 'offline' });
        const wrong = createRelayClient({ port: t.port, token: 'x'.repeat(48) });
        assert.equal((await wrong.relayStatus()).status, 401);
        const dead = createRelayClient({ port: 1, token: TOKEN });
        assert.deepEqual(await dead.relayStatus(), { status: 503, reason: 'offline' });
    } finally { t.close(); }
});

test('a misconfiguration is logged, once a minute per reason: no token, a refused token (401), an odd status', async () => {
    const t = await setup();
    try {
        const warns = [];
        let clock = 1_000_000;
        const logger = { warn: (m) => warns.push(m) };
        const settle = () => sleep(20);
        const none = createRelayClient({ port: t.port, token: '', logger, now: () => clock });
        assert.deepEqual(await none.relayStatus(), { status: 503, reason: 'offline' });
        assert.deepEqual(await none.relayChunk(U1, { offset: 0, length: 1, stream: Readable.from([Buffer.alloc(1)]) }), { status: 503, reason: 'offline' });
        await settle();
        assert.equal(warns.length, 1, warns.join('\n'));
        assert.match(warns[0], /VAULT_RELAY_TOKEN is not set/);
        clock += 61_000;
        await none.relayStatus();
        await settle();
        assert.equal(warns.length, 2, 'again after a minute');

        const wrong = createRelayClient({ port: t.port, token: 'x'.repeat(48), logger, now: () => clock });
        assert.equal((await wrong.relayStatus()).status, 401);
        assert.equal((await wrong.relayFinalize(U1)).status, 401);
        await settle();
        assert.equal(warns.filter((m) => /refused the token \(401\)/.test(m)).length, 1);

        // an odd status from something on the relay port
        const http = await import('node:http');
        const odd = http.createServer((req, res) => { res.statusCode = 500; res.end('{"error":"boom"}'); });
        await new Promise((r) => odd.listen(0, '127.0.0.1', r));
        try {
            const c = createRelayClient({ port: odd.address().port, token: TOKEN, logger, now: () => clock });
            assert.equal((await c.relayFinalize(U1)).status, 500);
            assert.equal((await c.relayFinalize(U1)).status, 500);
            await settle();
            const w = warns.filter((m) => /answered 500/.test(m));
            assert.equal(w.length, 1);
            assert.ok(!w[0].includes(U1), 'no upload id in the log');
        } finally { odd.close(); }
        // and a client without a logger stays quiet (and never throws)
        assert.deepEqual(await createRelayClient({ port: t.port, token: '' }).relayStatus(), { status: 503, reason: 'offline' });
    } finally { t.close(); }
});

test('a relay without a usable token does not listen; close() ends waiting polls', async () => {
    const none = createVaultRelay({ store: fakeStore(), token: 'short', ownerLive: async () => false });
    assert.equal(none.listen(0), null);
    none.close();
    const t = await setup();
    const poll = t.rx.next(2).catch(() => 'closed');
    await sleep(50);
    t.close();
    const r = await poll;
    assert.ok(r === null || r === 'closed');
});

test('attachVaultRelay stays off without a token; the owner notice names the file, size and link, never raw markdown', async () => {
    const { attachVaultRelay, ownerNotice, lateDoneAudit } = await import('../core/vault-relay/index.js');
    assert.deepEqual(lateDoneAudit({ original_name: 'a.zip', final_name: 'a (2).zip', size_bytes: 1234 }, { label: 'From Sam', formatBytes: (n) => `${n} B` }),
        { actorId: null, action: 'inbound_done', bytes: 1234, completed: true, detail: 'a (2).zip (1234 B) via upload link "From Sam"' });
    assert.match(lateDoneAudit({ original_name: 'b.zip', size_bytes: 1 }).detail, /via upload link "Unlabelled"/);
    const logs = [];
    const logger = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
    assert.equal(await attachVaultRelay(null, { env: {}, logger }), null);
    assert.ok(logs.some((m) => /VAULT_RELAY_TOKEN not set/.test(m)));
    const fmt = (n) => `${n} B`;
    const up = { original_name: 'a`b\n.zip', final_name: 'a_b (2).zip', size_bytes: 1234 };
    assert.equal(ownerNotice({ type: 'inbound_started', upload: up }, { label: 'From Sam', formatBytes: fmt }),
        'Vault: an upload to your PC has started: `ab.zip` (1234 B), from the link "From Sam".');
    assert.equal(ownerNotice({ type: 'inbound_done', upload: up }, { label: null, formatBytes: fmt }),
        'Vault: an upload to your PC has finished: `a_b (2).zip` (1234 B), from the link "an unnamed link".');
});

test('sweep abandons uploads untouched for 14+ days, queues one delete job each, leaves fresh and done ones alone', async () => {
    const t = await setup({ rows: {
        [U1]: { updated_at: NOW - 15 * DAY },
        [U2]: { updated_at: NOW - 13 * DAY },
        [U3]: { updated_at: NOW - 40 * DAY, status: 'done' },
    } });
    try {
        assert.equal(await t.relay.sweep(), 1);
        assert.equal(t.store.rows.get(U1).status, 'abandoned');
        assert.equal(t.store.rows.get(U2).status, 'uploading');
        assert.equal(t.store.rows.get(U3).status, 'done');
        const job = await t.rx.next(0);
        assert.equal(job.type, 'delete');
        assert.equal(job.uploadId, U1);
        assert.equal(await t.rx.next(0), null, 'exactly one delete job');
        assert.equal(await t.relay.sweep(), 0, 'a second sweep finds nothing new');
        assert.equal(t.store.calls.filter((c) => c[0] === 'markAbandoned').length, 1);
        await t.rx.ack(job.jobId, { ok: true, partLength: 0 });
    } finally { t.close(); }
});

test('sweep never throws: a failing store, or one failing row, does not stop the rest', async () => {
    const t = await setup({ rows: { [U1]: { updated_at: NOW - 20 * DAY }, [U2]: { updated_at: NOW - 20 * DAY } } });
    try {
        const real = t.store.markAbandoned;
        t.store.markAbandoned = async (id) => { if (id === U1) throw new Error('db gone'); return real(id); };
        assert.equal(await t.relay.sweep(), 1);
        assert.equal(t.store.rows.get(U2).status, 'abandoned');
        t.store.staleInbound = async () => { throw new Error('db down'); };
        assert.equal(await t.relay.sweep(), 0);
    } finally { t.close(); }
});

test('the sweeper runs on its timer, passes the configured days, and close() stops it', async () => {
    const t = await setup({ rows: { [U1]: { updated_at: NOW - 15 * DAY } } });
    try {
        t.relay.startSweeper({ intervalMs: 20, firstMs: 5, days: 7 });
        await until(() => t.store.rows.get(U1).status === 'abandoned');
        assert.ok(t.store.calls.some((c) => c[0] === 'staleInbound' && c[1] === 7));
    } finally { t.close(); }
    const n = t.store.calls.length;
    await sleep(80);
    assert.equal(t.store.calls.length, n, 'no sweeps after close');
});
