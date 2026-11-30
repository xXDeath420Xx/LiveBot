import './fixtures/test-log-dir.js';
/*
 * Vault "send to my PC" routes (dashboard/routes/vault-inbound.js, views/vault-in.ejs, the owner's section in vault.ejs).
 * DB-free: a real Express app on an ephemeral 127.0.0.1 port with a fake store (core/vault-inbound.js shapes) and a fake
 * relay client (core/vault-relay/client.js shapes); requests go out through node:http so headers like Connection are seen.
 *
 *   sender   unknown/revoked token -> 404; expired link refuses a new upload but takes a chunk for one already started;
 *            another link's upload id -> 404; relay results map to 200/409/503 paused/404/413; complete needs offset === size;
 *            password links need the unlock cookie (signed, httpOnly, SameSite=Strict, path-scoped to the token)
 *   owner    link create/list/revoke and the received list are BOT_OWNER_ID only; states come from relayStatus()
 *   audit    link create/revoke, inbound start/done (actor null for senders, detail = link label + file)
 *   views    vault-in.ejs and vault.ejs render in Dark, Light and Sand; the owner's section only for the owner
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import vault from '../core/vault-manager.js';
import { hashToken, linkState } from '../core/vault-inbound.js';
import { createVaultInboundRouter } from '../dashboard/routes/vault-inbound.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const OWNER = '100000000000000001';
const BEAR = '100000000000000002';
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const SECRET = 's'.repeat(48);

process.env.BOT_OWNER_ID = OWNER;
process.env.DASHBOARD_URL = 'https://example.test';
vault.isMember = async (id) => id === OWNER || id === BEAR;
vault.audit = async () => {};   // requireMemberApi audits a denial; no database here

const tok = (c) => c.repeat(43);
const T_ACTIVE = tok('A');
const T_EXPIRED = tok('B');
const T_REVOKED = tok('C');
const T_PASS = tok('D');
const T_ONE = tok('E');
const T_UNKNOWN = tok('F');
const U = (c) => c.repeat(32);

function linkRow(token, over = {}) {
    return {
        token_hash: hashToken(token), created_by: OWNER, label: 'For Sam', max_bytes: 300 * GiB, max_files: null,
        password_hash: null, expires_at: new Date(Date.now() + 7 * 86400000), revoked_at: null, files_started: 0,
        created_at: new Date('2026-11-29T10:00:00Z'), ...over,
    };
}

function fakeStore() {
    const links = new Map();
    const uploads = new Map();
    const calls = [];
    const addLink = (token, over) => { const r = linkRow(token, over); links.set(r.token_hash, r); return r; };
    const addUpload = (id, token, over = {}) => {
        const r = { upload_id: id, link_hash: hashToken(token), original_name: 'big.zip', folder: 'For Sam 2026-11-29',
            size_bytes: 32 * MiB, received_bytes: 0, status: 'uploading', final_name: null,
            created_at: new Date(), updated_at: new Date(), completed_at: null, ...over };
        uploads.set(id, r);
        return r;
    };
    let n = 0;
    return {
        links, uploads, calls, addLink, addUpload,
        async resolveInboundToken(token) { const r = links.get(hashToken(token)); return r ? { ...r } : null; },
        async checkInboundPassword(link, pw) { return !link.password_hash || link.password_hash === `h:${pw}`; },
        async linkUsage(hash) {
            let usedBytes = 0, openUploads = 0;
            for (const u of uploads.values()) {
                if (u.link_hash !== hash) continue;
                if (u.status !== 'abandoned') usedBytes += u.size_bytes;
                if (u.status === 'uploading') openUploads++;
            }
            return { usedBytes, openUploads };
        },
        async beginInbound(args) {
            calls.push(['beginInbound', args]);
            const st = linkState(args.link);
            if (st !== 'active') return { error: 'no', status: 410, code: st };
            if (!args.report || typeof args.report.folderBytes !== 'number') return { error: 'The receiving PC has not reported in.', status: 503, code: 'no_report' };
            const id = (++n).toString(16).padStart(32, '0');
            addUpload(id, T_ACTIVE, { link_hash: args.link.token_hash, original_name: args.name, size_bytes: args.size });
            return { uploadId: id, folder: 'For Sam 2026-11-29' };
        },
        async getInbound(id) { const r = uploads.get(id); return r ? { ...r } : null; },
        async openRemainingBytes() {
            let n = 0;
            for (const u of uploads.values()) if (u.status === 'uploading') n += Math.max(0, u.size_bytes - u.received_bytes);
            return n;
        },
        async createInboundLink(args) {
            calls.push(['createInboundLink', args]);
            const token = tok('Z');
            const r = addLink(token, { label: args.label || null, max_bytes: args.maxBytes || 300 * GiB, max_files: args.maxFiles ?? null,
                password_hash: args.password ? `h:${args.password}` : null });
            return { token, link: { ...r } };
        },
        async listInboundLinks() {
            return [...links.values()].map((r) => {
                const { password_hash: ph, ...rest } = r;
                let used = 0;
                for (const u of uploads.values()) if (u.link_hash === r.token_hash && u.status !== 'abandoned') used += u.size_bytes;
                return { ...rest, has_password: ph ? 1 : 0, used_bytes: used };
            });
        },
        async getInboundLink(hash) { const r = links.get(hash); return r ? { ...r } : null; },
        async revokeInboundLink(hash) {
            const r = links.get(hash);
            if (!r || r.revoked_at) return false;
            r.revoked_at = new Date();
            return true;
        },
        async listInbound() {
            return [...uploads.values()].map((u) => ({ ...u, link_label: links.get(u.link_hash)?.label ?? null }));
        },
        async openUploadsOfLink(hash) {
            return [...uploads.values()].filter((u) => u.link_hash === hash && u.status === 'uploading').map((u) => ({ ...u }));
        },
        async markAbandoned(id) {
            calls.push(['markAbandoned', id]);
            const u = uploads.get(id);
            if (!u || u.status !== 'uploading') return false;
            u.status = 'abandoned';
            return true;
        },
    };
}

function fakeRelay() {
    const relay = {
        calls: [],
        status: { status: 200, online: true, live: false, folderBytes: 10 * GiB, freeBytes: 1200 * GiB, reportedAt: '2026-11-29T10:00:00Z' },
        chunk: null,     // (uploadId, args) -> result; default: read the body, answer 200 offset + length
        finalize: null,
        async relayStatus() { relay.calls.push(['status']); return { ...relay.status }; },
        async relayChunk(uploadId, args) {
            relay.calls.push(['chunk', uploadId, { offset: args.offset, sha256: args.sha256, length: args.length }]);
            if (relay.chunk) return relay.chunk(uploadId, args);
            let got = 0;
            for await (const b of args.stream) got += b.length;
            relay.calls.push(['bodyBytes', got]);
            return { status: 200, offset: args.offset + got };
        },
        async relayFinalize(uploadId) {
            relay.calls.push(['finalize', uploadId]);
            return relay.finalize ? relay.finalize(uploadId) : { status: 200, finalName: 'big.zip', recorded: true };
        },
        abandon: null,
        async relayAbandon(uploadId) {
            relay.calls.push(['abandon', uploadId]);
            return relay.abandon ? relay.abandon(uploadId) : { status: 202, queued: true };
        },
    };
    return relay;
}

async function setup({ limits = {} } = {}) {
    const store = fakeStore();
    const relay = fakeRelay();
    const audits = [];
    store.addLink(T_ACTIVE);
    store.addLink(T_EXPIRED, { label: 'Old', expires_at: new Date(Date.now() - 1000) });
    store.addLink(T_REVOKED, { revoked_at: new Date() });
    store.addLink(T_PASS, { label: 'Locked', password_hash: 'h:hunter2' });
    store.addLink(T_ONE, { label: 'One', max_files: 1, files_started: 1 });

    const app = express();
    app.set('views', views);
    app.set('view engine', 'ejs');
    // The route tests look at which view and state were chosen; the real templates are rendered further down.
    app.engine('ejs', (file, locals, cb) => cb(null, JSON.stringify({
        view: path.basename(file), state: locals.state, mode: locals.link?.mode ?? null, error: locals.error ?? null,
        label: locals.link?.label ?? null, maxFiles: locals.link?.maxFiles ?? null,
    })));
    app.use((req, res, next) => {
        const id = req.headers['x-test-user'];
        req.user = id ? { id, username: `u${id.slice(-1)}` } : null;
        req.isAuthenticated = () => !!req.user;
        req.session = {};
        next();
    });
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use('/', createVaultInboundRouter({
        store, relay, audit: async (e) => { audits.push(e); }, secret: SECRET, chunkBytes: 16 * MiB,
        limits: { page: 1000, api: 1000, chunk: 1000, unlock: 1000, ...limits }, drainIdleMs: 300,
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = server.address().port;
    // keep-alive, so a normal answer is seen to keep the connection and an early one to close it
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const call = (method, url, { headers = {}, body = null, json } = {}) => new Promise((resolve, reject) => {
        let payload = body;
        const h = { ...headers };
        if (json !== undefined) { payload = Buffer.from(JSON.stringify(json)); h['content-type'] = 'application/json'; }
        if (payload !== null && typeof payload === 'string') payload = Buffer.from(payload);
        if (payload) h['content-length'] = String(payload.length);
        const req = http.request({ host: '127.0.0.1', port, method, path: url, headers: h, agent }, (res) => {
            const bufs = [];
            res.on('data', (b) => bufs.push(b));
            res.on('end', () => {
                const text = Buffer.concat(bufs).toString('utf8');
                let data = null;
                try { data = JSON.parse(text); } catch { /* not JSON */ }
                resolve({ status: res.statusCode, headers: res.headers, text, data });
            });
        });
        req.on('error', reject);
        if (payload) req.end(payload); else req.end();
    });
    return { store, relay, audits, server, call, close: () => new Promise((r) => { agent.destroy(); server.closeAllConnections?.(); server.close(r); }) };
}

const chunk = (offset, bytes, extra = {}) => ({
    headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': String(offset), ...extra },
    body: Buffer.alloc(bytes, 7),
});

// ── sender: tokens and link state ───────────────────────────────────────────────────────────

test('an unknown or revoked token is a 404 page and a 404 for every API call', async (t) => {
    const s = await setup();
    t.after(s.close);
    for (const token of [T_UNKNOWN, T_REVOKED]) {
        const page = await s.call('GET', `/vault/in/${token}`);
        assert.equal(page.status, 404);
        assert.deepEqual([page.data.view, page.data.state], ['vault-in.ejs', 'notfound']);
        assert.equal((await s.call('GET', `/vault/in/${token}/api/status`)).status, 404);
        const up = await s.call('POST', `/vault/in/${token}/api/uploads`, { json: { name: 'a.zip', size: 10 } });
        assert.equal(up.status, 404);
        assert.equal(up.data.code, 'not_found');
        assert.equal((await s.call('PATCH', `/vault/in/${token}/api/uploads/${U('1')}`, chunk(0, 10))).status, 404);
        assert.equal((await s.call('POST', `/vault/in/${token}/api/uploads/${U('1')}/complete`)).status, 404);
    }
    // A revoked link refuses chunks for an upload it had already started.
    s.store.addUpload(U('9'), T_REVOKED);
    assert.equal((await s.call('PATCH', `/vault/in/${T_REVOKED}/api/uploads/${U('9')}`, chunk(0, 10))).status, 404);
    assert.equal(s.relay.calls.filter((c) => c[0] === 'chunk').length, 0);
});

test('an expired link refuses a new upload but takes a chunk (and the finish) for an upload already started', async (t) => {
    const s = await setup();
    t.after(s.close);
    const up = await s.call('POST', `/vault/in/${T_EXPIRED}/api/uploads`, { json: { name: 'a.zip', size: 10 } });
    assert.equal(up.status, 410);
    assert.equal(up.data.code, 'expired');
    assert.equal(s.store.calls.filter((c) => c[0] === 'beginInbound').length, 0, 'refused before the store is asked');

    s.store.addUpload(U('2'), T_EXPIRED, { size_bytes: 20 });
    const r = await s.call('PATCH', `/vault/in/${T_EXPIRED}/api/uploads/${U('2')}`, chunk(0, 20));
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { offset: 20 });
    assert.deepEqual(s.relay.calls.find((c) => c[0] === 'bodyBytes'), ['bodyBytes', 20], 'the body streamed through to the relay');
    s.store.uploads.get(U('2')).received_bytes = 20;
    const done = await s.call('POST', `/vault/in/${T_EXPIRED}/api/uploads/${U('2')}/complete`);
    assert.equal(done.status, 200);
    assert.deepEqual(done.data, { done: true });
    s.store.uploads.get(U('2')).status = 'done';   // what the relay's finalize ack does to the row

    // The page: resume-only while an upload is open, a plain expired page otherwise.
    s.store.addUpload(U('3'), T_EXPIRED);
    const page = await s.call('GET', `/vault/in/${T_EXPIRED}`);
    assert.deepEqual([page.status, page.data.state, page.data.mode], [200, 'ok', 'resume']);
    s.store.uploads.delete(U('3'));
    const gone = await s.call('GET', `/vault/in/${T_EXPIRED}`);
    assert.deepEqual([gone.status, gone.data.state], [410, 'expired']);
    const status = await s.call('GET', `/vault/in/${T_EXPIRED}/api/status`);
    assert.deepEqual(status.data, { receiver: 'online', linkRemainingBytes: 0, linkState: 'expired' });
});

test('a one-file link whose file has started: no second file, but the started one can resume', async (t) => {
    const s = await setup();
    t.after(s.close);
    assert.equal((await s.call('GET', `/vault/in/${T_ONE}`)).status, 410);
    s.store.addUpload(U('4'), T_ONE);
    const page = await s.call('GET', `/vault/in/${T_ONE}`);
    assert.deepEqual([page.status, page.data.mode, page.data.maxFiles], [200, 'resume', 1]);
    const up = await s.call('POST', `/vault/in/${T_ONE}/api/uploads`, { json: { name: 'b.zip', size: 10 } });
    assert.deepEqual([up.status, up.data.code], [410, 'files_used']);
    const row = await s.call('GET', `/vault/in/${T_ONE}/api/uploads/${U('4')}`);
    assert.equal(row.status, 200);
    assert.deepEqual(row.data, { uploadId: U('4'), name: 'big.zip', size: 32 * MiB, offset: 0, done: false, chunkBytes: 16 * MiB });
});

test('another link\'s upload id is a 404 on every upload route, and the relay is never called', async (t) => {
    const s = await setup();
    t.after(s.close);
    s.store.addUpload(U('5'), T_EXPIRED);
    assert.equal((await s.call('GET', `/vault/in/${T_ACTIVE}/api/uploads/${U('5')}`)).status, 404);
    const p = await s.call('PATCH', `/vault/in/${T_ACTIVE}/api/uploads/${U('5')}`, chunk(0, 10));
    assert.deepEqual([p.status, p.data.code], [404, 'unknown_upload']);
    assert.equal((await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads/${U('5')}/complete`)).status, 404);
    assert.equal((await s.call('GET', `/vault/in/${T_ACTIVE}/api/uploads/not-an-id`)).status, 404);
    assert.equal(s.relay.calls.filter((c) => c[0] === 'chunk' || c[0] === 'finalize').length, 0);
});

// ── sender: starting, chunks, finishing ─────────────────────────────────────────────────────

test('starting an upload: the PC\'s report comes only from a successful relayStatus(); the answer has the chunk size', async (t) => {
    const s = await setup();
    t.after(s.close);
    const ok = await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads`, { json: { name: 'big.zip', size: 250 * GiB } });
    assert.equal(ok.status, 200);
    assert.deepEqual(Object.keys(ok.data).sort(), ['chunkBytes', 'uploadId']);
    assert.equal(ok.data.chunkBytes, 16 * MiB);
    const first = s.store.calls.find((c) => c[0] === 'beginInbound')[1];
    assert.deepEqual(first.report, { folderBytes: 10 * GiB, freeBytes: 1200 * GiB });
    assert.equal(first.name, 'big.zip');
    assert.equal(first.size, 250 * GiB);
    assert.match(first.ipHash, /^[0-9a-f]{64}$/, 'the sender IP is stored hashed');

    s.relay.status = { status: 503, reason: 'offline' };
    const off = await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads`, { json: { name: 'c.zip', size: 10 } });
    assert.equal(off.status, 503);
    assert.equal(off.data.code, 'no_report');
    assert.ok(off.data.error.length > 10, 'a plain message');
    assert.equal(s.store.calls.filter((c) => c[0] === 'beginInbound')[1][1].report, null);

    for (const body of [{ name: 'x', size: 0 }, { name: 'x', size: 1.5 }, { name: 'x', size: '10' }, { name: '', size: 10 }, { size: 10 }]) {
        const r = await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads`, { json: body });
        assert.equal(r.status, 400, JSON.stringify(body));
    }
});

test('relay results reach the sender as 200 / 409 / 503 paused / 404 / 413, with Connection: close after an early answer', async (t) => {
    const s = await setup();
    t.after(s.close);
    s.store.addUpload(U('6'), T_ACTIVE, { size_bytes: 64 * MiB });
    const url = `/vault/in/${T_ACTIVE}/api/uploads/${U('6')}`;
    const sha = 'ab'.repeat(32);

    const ok = await s.call('PATCH', url, chunk(0, 4096, { 'x-chunk-sha256': sha }));
    assert.deepEqual([ok.status, ok.data], [200, { offset: 4096 }]);
    assert.deepEqual(s.relay.calls.find((c) => c[0] === 'chunk')[2], { offset: 0, sha256: sha, length: 4096 });

    const early = (result) => () => Promise.resolve(result);   // answers without reading the body
    const cases = [
        [{ status: 503, reason: 'live' }, 503, { paused: 'offline', retryAfter: 15 }],   // senders are not told the owner is live
        [{ status: 503, reason: 'offline' }, 503, { paused: 'offline', retryAfter: 15 }],
        [{ status: 503, reason: 'busy' }, 503, { paused: 'busy', retryAfter: 5 }],
        [{ status: 502, reason: 'write_failed' }, 503, { paused: 'busy', retryAfter: 5 }],
        [{ status: 409, offset: 1024 }, 409, { offset: 1024 }],
        [{ status: 404, reason: 'unknown_upload' }, 404, null],
        [{ status: 413, reason: 'too_large' }, 413, null],
        [{ status: 411, reason: 'length_required' }, 411, null],
        [{ status: 400, reason: 'past_end' }, 400, null],
        // a misconfiguration is not "the PC is offline": retrying
        [{ status: 401 }, 503, { paused: 'busy', retryAfter: 5 }],
        [{ status: 500 }, 503, { paused: 'busy', retryAfter: 5 }],
        [{ status: 418 }, 503, { paused: 'busy', retryAfter: 5 }],
    ];
    for (const [result, status, body] of cases) {
        s.relay.chunk = early(result);
        const r = await s.call('PATCH', url, chunk(0, 256 * 1024));
        assert.equal(r.status, status, JSON.stringify(result));
        if (body) assert.deepEqual(r.data, body, JSON.stringify(result));
        else assert.ok(r.data.code && r.data.error, `${status}: { error, code }`);
        if (status === 503) assert.equal(r.headers['retry-after'], String(body.retryAfter));
        assert.equal(r.headers.connection, 'close', `${status}: the unread body closes the connection`);
    }
    // A full read and a normal answer keeps the connection.
    s.relay.chunk = null;
    const fine = await s.call('PATCH', url, chunk(0, 1024));
    assert.equal(fine.status, 200);
    assert.notEqual(fine.headers.connection, 'close');
});

// A sender whose body arrives a piece at a time, as it does through nginx (no request buffering) and cf-edge.
function slowPatch(port, url, { size, piece = 64 * 1024, everyMs = 20, stopAfter = Infinity, headers = {} }) {
    return new Promise((resolve) => {
        const out = { lastWriteAt: null, answeredAt: null, error: null, status: null, data: null, headers: null, sent: 0 };
        let tick = null;
        const req = http.request({ host: '127.0.0.1', port, method: 'PATCH', path: url, agent: false,
            headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': '0', 'content-length': String(size), ...headers } }, (res) => {
            out.answeredAt = Date.now();
            out.status = res.statusCode;
            out.headers = res.headers;
            const bufs = [];
            res.on('data', (b) => bufs.push(b));
            res.on('end', () => { try { out.data = JSON.parse(Buffer.concat(bufs).toString()); } catch { /* not JSON */ } clearInterval(tick); resolve(out); });
        });
        req.on('error', (e) => { out.error = e.code || e.message; clearInterval(tick); resolve(out); });
        let n = 0;
        tick = setInterval(() => {
            if (n >= stopAfter || out.sent >= size) return;
            const len = Math.min(piece, size - out.sent);
            out.sent += len; n++;
            req.write(Buffer.alloc(len, 1));
            out.lastWriteAt = Date.now();
            if (out.sent >= size) req.end();
        }, everyMs);
    });
}

test('an answer decided before the body was read waits for the whole body (drained, never kept), so a slow sender gets it', async (t) => {
    const s = await setup();
    t.after(s.close);
    const port = s.server.address().port;
    s.store.addUpload(U('6'), T_ACTIVE, { size_bytes: 64 * MiB });
    s.store.addUpload(U('7'), T_ACTIVE, { size_bytes: 64 * MiB, received_bytes: 4096 });
    // the relay answers at once without reading a byte (PC offline); and a stale offset (409) refused before the relay
    s.relay.chunk = () => Promise.resolve({ status: 503, reason: 'offline' });
    for (const [id, status] of [[U('6'), 503], [U('7'), 409]]) {
        const r = await slowPatch(port, `/vault/in/${T_ACTIVE}/api/uploads/${id}`, { size: MiB, piece: 64 * 1024, everyMs: 20 });
        assert.equal(r.error, null, `${status}: no reset`);
        assert.equal(r.status, status);
        assert.equal(r.sent, MiB, `${status}: the sender got to send all of it`);
        assert.ok(r.answeredAt >= r.lastWriteAt, `${status}: answered after the last byte, not while the sender was still writing`);
        assert.equal(r.headers.connection, 'close');
    }
    assert.deepEqual(s.relay.calls.filter((c) => c[0] === 'chunk').length, 1, 'the 409 never reached the relay');
});

test('a sender that goes quiet mid-body after an early answer is answered once nothing came for the idle limit', async (t) => {
    const s = await setup();
    t.after(s.close);
    const port = s.server.address().port;
    s.store.addUpload(U('8'), T_ACTIVE, { size_bytes: 64 * MiB });
    s.relay.chunk = () => Promise.resolve({ status: 503, reason: 'busy' });
    const r = await slowPatch(port, `/vault/in/${T_ACTIVE}/api/uploads/${U('8')}`, { size: MiB, stopAfter: 3 });
    assert.equal(r.status, 503);
    assert.deepEqual(r.data, { paused: 'busy', retryAfter: 5 });
    const gap = r.answeredAt - r.lastWriteAt;
    assert.ok(gap >= 250 && gap < 2000, `answered ${gap} ms after the last byte (idle limit 300 ms)`);

    // no usable length (chunked): never read, answered at once
    const t0 = Date.now();
    const c = await new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'PATCH', path: `/vault/in/${T_ACTIVE}/api/uploads/${U('8')}`, agent: false,
            headers: { 'content-type': 'application/octet-stream', 'x-upload-offset': '0', 'transfer-encoding': 'chunked' } }, (res) => {
            res.resume();
            res.on('end', () => { resolve(res.statusCode); req.destroy(); });
        });
        req.on('error', () => resolve('error'));
        req.write(Buffer.alloc(1024));   // and never ends
    });
    assert.equal(c, 411);
    assert.ok(Date.now() - t0 < 1000, 'answered at once');
});

test('chunk requests are checked before anything reaches the relay', async (t) => {
    const s = await setup();
    t.after(s.close);
    s.store.addUpload(U('7'), T_ACTIVE, { size_bytes: 100, received_bytes: 40 });
    const url = `/vault/in/${T_ACTIVE}/api/uploads/${U('7')}`;
    const stale = await s.call('PATCH', url, chunk(0, 10));
    assert.deepEqual([stale.status, stale.data], [409, { offset: 40 }], 'the DB offset wins');
    assert.equal((await s.call('PATCH', url, chunk(40, 61))).status, 400, 'past the end of the file');
    assert.equal((await s.call('PATCH', url, { headers: { 'x-upload-offset': '40' }, body: Buffer.alloc(10) })).status, 415);
    assert.equal((await s.call('PATCH', url, chunk(40, 10, { 'x-chunk-sha256': 'nothex' }))).status, 400);
    assert.equal((await s.call('PATCH', url, { headers: { 'content-type': 'application/octet-stream' }, body: Buffer.alloc(10) })).status, 400);
    assert.equal((await s.call('PATCH', url, chunk('-1', 10))).status, 400);
    s.store.addUpload(U('8'), T_ACTIVE, { status: 'abandoned' });
    assert.equal((await s.call('PATCH', `/vault/in/${T_ACTIVE}/api/uploads/${U('8')}`, chunk(0, 10))).status, 410);
    assert.equal((await s.call('GET', `/vault/in/${T_ACTIVE}/api/uploads/${U('8')}`)).status, 410);
    assert.equal(s.relay.calls.filter((c) => c[0] === 'chunk').length, 0);
});

test('a pipelined slice ahead of the confirmed offset reaches the relay; behind it, or more than 512 MiB ahead, is 409 with the DB offset', async (t) => {
    const s = await setup();
    t.after(s.close);
    s.store.addUpload(U('9'), T_ACTIVE, { size_bytes: 1024 * MiB, received_bytes: 4096 });
    const url = `/vault/in/${T_ACTIVE}/api/uploads/${U('9')}`;
    const ahead = await s.call('PATCH', url, chunk(4096 + 32 * MiB, 10));
    assert.equal(ahead.status, 200);
    assert.deepEqual(s.relay.calls.filter((c) => c[0] === 'chunk').map((c) => c[2].offset), [4096 + 32 * MiB]);
    const behind = await s.call('PATCH', url, chunk(0, 10));
    assert.deepEqual([behind.status, behind.data], [409, { offset: 4096 }]);
    const wild = await s.call('PATCH', url, chunk(4096 + 512 * MiB + 1, 10));
    assert.deepEqual([wild.status, wild.data], [409, { offset: 4096 }]);
    assert.equal(s.relay.calls.filter((c) => c[0] === 'chunk').length, 1);
});

test('validated chunk PATCHes have their own, higher per-IP limit; bogus ones stay at the API limit and never reach it', async (t) => {
    const s = await setup({ limits: { api: 3, chunk: 6 } });
    t.after(s.close);
    s.store.addUpload(U('9'), T_ACTIVE, { size_bytes: 1024 * MiB });
    const url = `/vault/in/${T_ACTIVE}/api/uploads/${U('9')}`;
    const got = [];
    for (let i = 0; i < 7; i++) got.push((await s.call('PATCH', url, chunk(i * 10, 10))).status);
    assert.deepEqual(got, [200, 200, 200, 200, 200, 200, 429], 'six chunks pass although the API limit is 3; the 7th is limited');
    const st = [];
    for (let i = 0; i < 4; i++) st.push((await s.call('GET', `/vault/in/${T_ACTIVE}/api/status`)).status);
    assert.deepEqual(st, [200, 200, 200, 429], 'the API limit is untouched by the chunks');
    // A bogus token, another upload id, a wild offset: they count at the API rate (3 here), on their own counter.
    const bad = [];
    const T_BOGUS = 'Z'.repeat(43);
    bad.push((await s.call('PATCH', `/vault/in/${T_BOGUS}/api/uploads/${U('9')}`, chunk(0, 10))).status);
    bad.push((await s.call('PATCH', `/vault/in/${T_ACTIVE}/api/uploads/${U('e')}`, chunk(0, 10))).status);
    bad.push((await s.call('PATCH', url, chunk(1000 * MiB, 10))).status);
    bad.push((await s.call('PATCH', `/vault/in/${T_BOGUS}/api/uploads/${U('9')}`, chunk(0, 10))).status);
    assert.deepEqual(bad, [404, 404, 409, 429], 'three bogus PATCHes, then limited although valid ones had room');
    assert.equal(s.relay.calls.filter((c) => c[0] === 'chunk').length, 6, 'none of them reached the relay');
});

test('complete needs offset === size; then relayFinalize decides (200 done, 503 paused); done is idempotent', async (t) => {
    const s = await setup();
    t.after(s.close);
    s.store.addUpload(U('a'), T_ACTIVE, { size_bytes: 100, received_bytes: 60 });
    const url = `/vault/in/${T_ACTIVE}/api/uploads/${U('a')}/complete`;
    const early = await s.call('POST', url);
    assert.deepEqual([early.status, early.data], [409, { offset: 60 }]);
    assert.equal(s.relay.calls.filter((c) => c[0] === 'finalize').length, 0);

    s.store.uploads.get(U('a')).received_bytes = 100;
    s.relay.finalize = () => ({ status: 503, reason: 'live' });
    const paused = await s.call('POST', url);
    assert.deepEqual([paused.status, paused.data], [503, { paused: 'offline', retryAfter: 15 }], 'live reads offline to a sender');

    for (const status of [401, 500]) {
        s.relay.finalize = () => ({ status });
        const bad = await s.call('POST', url);
        assert.deepEqual([bad.status, bad.data], [503, { paused: 'busy', retryAfter: 5 }], `finalize ${status}`);
    }

    s.relay.finalize = null;
    const done = await s.call('POST', url);
    assert.deepEqual([done.status, done.data], [200, { done: true }]);
    s.store.uploads.get(U('a')).status = 'done';
    assert.deepEqual((await s.call('POST', url)).data, { done: true });
    assert.equal(s.relay.calls.filter((c) => c[0] === 'finalize').length, 4, 'a done upload is not finalized again');
});

test('status: receiver online/offline/live and what the link has left', async (t) => {
    const s = await setup();
    t.after(s.close);
    s.store.addUpload(U('b'), T_ACTIVE, { size_bytes: 100 * GiB });
    const url = `/vault/in/${T_ACTIVE}/api/status`;
    assert.deepEqual((await s.call('GET', url)).data, { receiver: 'online', linkRemainingBytes: 200 * GiB, linkState: 'active' });
    s.relay.status = { ...s.relay.status, live: true };
    assert.equal((await s.call('GET', url)).data.receiver, 'offline', 'a sender is never told the owner is live');
    assert.ok(!JSON.stringify((await s.call('GET', url)).data).includes('live'));
    s.relay.status = { ...s.relay.status, live: false, online: false };
    assert.equal((await s.call('GET', url)).data.receiver, 'offline');
    s.relay.status = { status: 503, reason: 'offline' };
    assert.equal((await s.call('GET', url)).data.receiver, 'offline');
});

// ── sender: password links ──────────────────────────────────────────────────────────────────

test('a password link shows the unlock form; the API needs the signed, path-scoped unlock cookie', async (t) => {
    const s = await setup();
    t.after(s.close);
    const page = await s.call('GET', `/vault/in/${T_PASS}`);
    assert.deepEqual([page.status, page.data.state], [200, 'locked']);
    const locked = await s.call('GET', `/vault/in/${T_PASS}/api/status`);
    assert.deepEqual([locked.status, locked.data.code], [401, 'locked']);
    assert.equal((await s.call('POST', `/vault/in/${T_PASS}/api/uploads`, { json: { name: 'a', size: 1 } })).status, 401);

    const form = (pw) => ({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=${encodeURIComponent(pw)}` });
    const wrong = await s.call('POST', `/vault/in/${T_PASS}/unlock`, form('nope'));
    assert.deepEqual([wrong.status, wrong.data.state], [401, 'locked']);
    assert.ok(wrong.data.error);
    assert.equal(wrong.headers['set-cookie'], undefined);
    assert.ok(s.audits.some((a) => a.action === 'inbound_password_fail' && a.actorId === null && /Locked/.test(a.detail)));

    const right = await s.call('POST', `/vault/in/${T_PASS}/unlock`, form('hunter2'));
    assert.equal(right.status, 303);
    assert.equal(right.headers.location, `/vault/in/${T_PASS}`);
    const set = right.headers['set-cookie'][0];
    assert.match(set, new RegExp(`Path=/vault/in/${T_PASS}(;|$)`));
    assert.match(set, /HttpOnly/i);
    assert.match(set, /SameSite=Strict/i);
    const cookie = set.split(';')[0];

    const unlocked = await s.call('GET', `/vault/in/${T_PASS}/api/status`, { headers: { cookie } });
    assert.equal(unlocked.status, 200);
    assert.equal((await s.call('GET', `/vault/in/${T_PASS}`, { headers: { cookie } })).data.state, 'ok');

    // The cookie is bound to its link and cannot be edited.
    const name = cookie.split('=')[0];
    const value = cookie.slice(name.length + 1);
    s.store.addLink(tok('G'), { password_hash: 'h:hunter2' });
    assert.equal((await s.call('GET', `/vault/in/${tok('G')}/api/status`, { headers: { cookie } })).status, 401, 'another link');
    const [exp, sig] = value.split('.');
    const later = `${name}=${Number(exp) + 86400000}.${sig}`;
    assert.equal((await s.call('GET', `/vault/in/${T_PASS}/api/status`, { headers: { cookie: later } })).status, 401, 'edited expiry');
    const old = `${name}=${Date.now() - 1000}.${sig}`;
    assert.equal((await s.call('GET', `/vault/in/${T_PASS}/api/status`, { headers: { cookie: old } })).status, 401, 'expired cookie');
});

// ── owner ───────────────────────────────────────────────────────────────────────────────────

test('only the owner creates, lists and revokes links and sees received uploads; a member (Bear) gets 403', async (t) => {
    const s = await setup();
    t.after(s.close);
    const as = (id) => ({ 'x-test-user': id });
    const body = { label: 'For Sam', maxGiB: 250, maxFiles: 1, days: 3, password: 'pw' };

    assert.equal((await s.call('POST', '/vault/api/inbound/links', { json: body })).status, 401);
    for (const [m, u] of [['POST', '/vault/api/inbound/links'], ['GET', '/vault/api/inbound/links'], ['GET', '/vault/api/inbound/uploads'],
        ['POST', `/vault/api/inbound/links/${hashToken(T_ACTIVE)}/revoke`], ['POST', `/vault/api/inbound/uploads/${U('1')}/stop`]]) {
        const r = await s.call(m, u, { headers: as(BEAR), json: m === 'POST' ? body : undefined });
        assert.equal(r.status, 403, `${m} ${u}`);
    }
    assert.equal((await s.call('POST', '/vault/api/inbound/links', { headers: as('100000000000000003'), json: body })).status, 403, 'not a member');
    assert.equal(s.store.calls.filter((c) => c[0] === 'createInboundLink').length, 0);

    const made = await s.call('POST', '/vault/api/inbound/links', { headers: as(OWNER), json: body });
    assert.equal(made.status, 200);
    assert.equal(made.data.url, `https://example.test/vault/in/${tok('Z')}`);
    assert.equal(made.data.link.tokenHash, hashToken(tok('Z')));
    assert.equal(made.data.link.hasPassword, true);
    assert.equal(made.data.link.password_hash, undefined);
    assert.equal(JSON.stringify(made.data).includes('h:pw'), false, 'no password hash leaves the server');
    const args = s.store.calls.find((c) => c[0] === 'createInboundLink')[1];
    assert.deepEqual(args, { createdBy: OWNER, label: 'For Sam', maxBytes: 250 * GiB, maxFiles: 1, days: 3, password: 'pw' });

    for (const bad of [{ maxGiB: 501 }, { maxGiB: -1 }, { maxGiB: 'lots' }, { maxFiles: 0 }, { days: 31 }, { password: 7 }]) {
        const r = await s.call('POST', '/vault/api/inbound/links', { headers: as(OWNER), json: { ...body, ...bad } });
        assert.equal(r.status, 400, JSON.stringify(bad));
    }
    const defaults = await s.call('POST', '/vault/api/inbound/links', { headers: as(OWNER), json: {} });
    assert.equal(defaults.status, 200);
    assert.deepEqual(s.store.calls.filter((c) => c[0] === 'createInboundLink').pop()[1],
        { createdBy: OWNER, label: null, maxBytes: null, maxFiles: null, days: 7, password: null });

    const list = await s.call('GET', '/vault/api/inbound/links', { headers: as(OWNER) });
    assert.equal(list.status, 200);
    const one = list.data.links.find((l) => l.tokenHash === hashToken(T_ONE));
    assert.deepEqual([one.state, one.maxFiles, one.hasPassword], ['files_used', 1, false]);
    assert.equal(list.data.links.find((l) => l.tokenHash === hashToken(T_EXPIRED)).state, 'expired');

    const rv = await s.call('POST', `/vault/api/inbound/links/${hashToken(T_ACTIVE)}/revoke`, { headers: as(OWNER) });
    assert.deepEqual([rv.status, rv.data], [200, { ok: true, stopped: 0 }]);
    assert.equal((await s.call('GET', `/vault/in/${T_ACTIVE}`)).status, 404, 'a revoked link is gone at once');
    assert.equal((await s.call('POST', '/vault/api/inbound/links/nothex/revoke', { headers: as(OWNER) })).status, 400);
});

test('creating a link: refused when its cap does not fit the free space in the area; allowed when it fits; allowed with a note without a report', async (t) => {
    const s = await setup();
    t.after(s.close);
    const as = { 'x-test-user': OWNER };
    const creates = () => s.store.calls.filter((c) => c[0] === 'createInboundLink').length;
    // 500 GiB area: 400 GiB in the PC folder + 50 GiB still to come for an open upload -> 50 GiB left.
    s.relay.status = { ...s.relay.status, folderBytes: 400 * GiB };
    s.store.addUpload(U('f'), T_ACTIVE, { size_bytes: 60 * GiB, received_bytes: 10 * GiB });

    const no = await s.call('POST', '/vault/api/inbound/links', { headers: as, json: { label: 'Big', maxGiB: 60 } });
    assert.equal(no.status, 507);
    assert.match(no.data.error, /Only 50\.0 GB of the receiving area is free right now, so a 60\.0 GB link would not fit/);
    assert.equal(creates(), 0, 'nothing created');
    const dflt = await s.call('POST', '/vault/api/inbound/links', { headers: as, json: {} });
    assert.equal(dflt.status, 507, 'the default cap (300 GiB) is checked too');
    assert.equal(creates(), 0);

    const fits = await s.call('POST', '/vault/api/inbound/links', { headers: as, json: { label: 'Fits', maxGiB: 50 } });
    assert.equal(fits.status, 200);
    assert.equal(fits.data.note, undefined);
    assert.equal(creates(), 1);

    s.relay.status = { status: 503, reason: 'offline' };
    const off = await s.call('POST', '/vault/api/inbound/links', { headers: as, json: { label: 'Offline', maxGiB: 300 } });
    assert.equal(off.status, 200);
    assert.match(off.data.note, /checked when an upload starts/);
    s.relay.status = { status: 200, online: false, live: false, folderBytes: null, freeBytes: null, reportedAt: null };
    const never = await s.call('POST', '/vault/api/inbound/links', { headers: as, json: { label: 'Never reported', maxGiB: 300 } });
    assert.equal(never.status, 200);
    assert.match(never.data.note, /checked when an upload starts/);
    assert.equal(creates(), 3);
});

test('the received list: state from relayStatus() (uploading / paused_offline / paused_live / done / abandoned) and the receiver', async (t) => {
    const s = await setup();
    t.after(s.close);
    s.store.addUpload(U('c'), T_ACTIVE, { received_bytes: 5 });
    s.store.addUpload(U('d'), T_ACTIVE, { status: 'done', received_bytes: 32 * MiB, final_name: 'big (2).zip' });
    s.store.addUpload(U('e'), T_ACTIVE, { status: 'abandoned' });
    const get = async () => (await s.call('GET', '/vault/api/inbound/uploads', { headers: { 'x-test-user': OWNER } })).data;
    const state = (d, id) => d.uploads.find((u) => u.uploadId === id).state;

    let d = await get();
    assert.deepEqual([state(d, U('c')), state(d, U('d')), state(d, U('e'))], ['uploading', 'done', 'abandoned']);
    const c = d.uploads.find((u) => u.uploadId === U('c'));
    assert.deepEqual([c.name, c.size, c.received, c.linkLabel], ['big.zip', 32 * MiB, 5, 'For Sam']);
    assert.equal(d.uploads.find((u) => u.uploadId === U('d')).finalName, 'big (2).zip');
    assert.deepEqual(d.receiver, { state: 'online', online: true, live: false, folderBytes: 10 * GiB, freeBytes: 1200 * GiB,
        reportedAt: '2026-11-29T10:00:00Z', areaBytes: 500 * GiB });

    s.relay.status = { ...s.relay.status, live: true };
    assert.equal(state(await get(), U('c')), 'paused_live');
    s.relay.status = { ...s.relay.status, live: false, online: false };
    assert.equal(state(await get(), U('c')), 'paused_offline');
    s.relay.status = { status: 503, reason: 'offline' };
    d = await get();
    assert.equal(state(d, U('c')), 'paused_offline');
    assert.deepEqual([d.receiver.state, d.receiver.folderBytes], ['offline', null]);
});

test('revoking a link stops its open uploads at once: abandoned, delete job asked of the relay, audited; done ones untouched', async (t) => {
    const s = await setup();
    t.after(s.close);
    const as = { 'x-test-user': OWNER };
    s.store.addUpload(U('1'), T_ACTIVE, { received_bytes: 5 * MiB });
    s.store.addUpload(U('2'), T_ACTIVE, { status: 'done', received_bytes: 32 * MiB });
    s.store.addUpload(U('3'), T_EXPIRED);   // another link's: untouched
    const rv = await s.call('POST', `/vault/api/inbound/links/${hashToken(T_ACTIVE)}/revoke`, { headers: as });
    assert.deepEqual([rv.status, rv.data], [200, { ok: true, stopped: 1 }]);
    assert.deepEqual([s.store.uploads.get(U('1')).status, s.store.uploads.get(U('2')).status, s.store.uploads.get(U('3')).status],
        ['abandoned', 'done', 'uploading']);
    assert.deepEqual(s.relay.calls.filter((c) => c[0] === 'abandon'), [['abandon', U('1')]]);
    const stop = s.audits.filter((a) => a.action === 'inbound_stop');
    assert.equal(stop.length, 1);
    assert.equal(stop[0].actorId, OWNER);
    assert.match(stop[0].detail, /big\.zip/);
    assert.match(stop[0].detail, /For Sam/);
    assert.match(stop[0].detail, /link was revoked/);
    // the sender's next chunk for it is refused (410), never streamed to the relay
    const r = await s.call('PATCH', `/vault/in/${T_ACTIVE}/api/uploads/${U('1')}`, chunk(5 * MiB, 10));
    assert.equal(r.status, 404, 'the link is gone');
    assert.equal(s.relay.calls.filter((c) => c[0] === 'chunk').length, 0);

    // The relay being down does not keep the upload open: it is abandoned anyway (the receiver's hello deletes the .part).
    s.store.addUpload(U('4'), T_EXPIRED);
    s.relay.abandon = () => ({ status: 503, reason: 'offline' });
    const rv2 = await s.call('POST', `/vault/api/inbound/links/${hashToken(T_EXPIRED)}/revoke`, { headers: as });
    assert.deepEqual(rv2.data, { ok: true, stopped: 2 });
    assert.equal(s.store.uploads.get(U('4')).status, 'abandoned');
    // a repeat revoke stops nothing more
    assert.deepEqual((await s.call('POST', `/vault/api/inbound/links/${hashToken(T_EXPIRED)}/revoke`, { headers: as })).data, { ok: false, stopped: 0 });
});

test('the owner can stop one upload: owner only, 404 unknown, 409 when not in progress; it is abandoned, deleted and audited', async (t) => {
    const s = await setup();
    t.after(s.close);
    s.store.addUpload(U('5'), T_ACTIVE, { received_bytes: MiB });
    s.store.addUpload(U('6'), T_ACTIVE, { status: 'done' });
    const url = (id) => `/vault/api/inbound/uploads/${id}/stop`;
    assert.equal((await s.call('POST', url(U('5')))).status, 401);
    assert.equal((await s.call('POST', url(U('5')), { headers: { 'x-test-user': BEAR } })).status, 403);
    assert.equal(s.store.uploads.get(U('5')).status, 'uploading', 'nothing stopped by a member');
    const as = { 'x-test-user': OWNER };
    assert.equal((await s.call('POST', url('nothex'), { headers: as })).status, 400);
    assert.equal((await s.call('POST', url(U('9')), { headers: as })).status, 404);
    assert.equal((await s.call('POST', url(U('6')), { headers: as })).status, 409);
    const ok = await s.call('POST', url(U('5')), { headers: as });
    assert.deepEqual([ok.status, ok.data], [200, { ok: true }]);
    assert.equal(s.store.uploads.get(U('5')).status, 'abandoned');
    assert.deepEqual(s.relay.calls.filter((c) => c[0] === 'abandon'), [['abandon', U('5')]]);
    const a = s.audits.filter((x) => x.action === 'inbound_stop');
    assert.equal(a.length, 1);
    assert.match(a[0].detail, /stopped by the owner/);
    assert.equal((await s.call('POST', url(U('5')), { headers: as })).status, 409, 'a second stop is refused');
    const up = await s.call('GET', `/vault/in/${T_ACTIVE}/api/uploads/${U('5')}`);
    assert.equal(up.status, 410, 'the sender is told it was stopped');
});

// ── audit ───────────────────────────────────────────────────────────────────────────────────

test('link create/revoke and inbound start/done are audited; senders have no actor; detail names the link and the file', async (t) => {
    const s = await setup();
    t.after(s.close);
    await s.call('POST', '/vault/api/inbound/links', { headers: { 'x-test-user': OWNER }, json: { label: 'For Sam', maxGiB: 300 } });
    await s.call('POST', `/vault/api/inbound/links/${hashToken(T_EXPIRED)}/revoke`, { headers: { 'x-test-user': OWNER } });
    const start = await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads`, { json: { name: 'big.zip', size: 16 } });
    const id = start.data.uploadId;
    await s.call('PATCH', `/vault/in/${T_ACTIVE}/api/uploads/${id}`, chunk(0, 16));
    s.store.uploads.get(id).received_bytes = 16;
    await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads/${id}/complete`);

    const by = (action) => s.audits.filter((a) => a.action === action);
    assert.equal(by('inbound_link_create').length, 1);
    assert.equal(by('inbound_link_create')[0].actorId, OWNER);
    assert.match(by('inbound_link_create')[0].detail, /For Sam/);
    assert.equal(by('inbound_link_revoke')[0].actorId, OWNER);
    assert.match(by('inbound_link_revoke')[0].detail, /Old/);
    for (const action of ['inbound_start', 'inbound_done']) {
        assert.equal(by(action).length, 1, action);
        assert.equal(by(action)[0].actorId, null, action);
        assert.match(by(action)[0].detail, /big\.zip/, action);
        assert.match(by(action)[0].detail, /For Sam/, action);
        assert.ok(by(action)[0].ip, action);
    }
    assert.equal(by('inbound_done')[0].bytes, 16);

    // A done the relay reached by a late ack (not "recorded" by this call) was audited relay-side: no second row.
    const again = await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads`, { json: { name: 'two.zip', size: 16 } });
    const id2 = again.data.uploadId;
    s.store.uploads.get(id2).received_bytes = 16;
    s.relay.finalize = () => ({ status: 200, finalName: 'two.zip' });
    assert.deepEqual((await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads/${id2}/complete`)).data, { done: true });
    s.store.uploads.get(id2).status = 'done';
    assert.deepEqual((await s.call('POST', `/vault/in/${T_ACTIVE}/api/uploads/${id2}/complete`)).data, { done: true });
    assert.equal(by('inbound_done').length, 1, 'one row per finished upload');
});

// ── views ───────────────────────────────────────────────────────────────────────────────────

const engine = createViewEngine({ viewsDir: views, publicDir: path.join(root, 'dashboard/public'), cache: false });
const themed = (theme) => ({ uiTheme: theme, uiStyle: 'cards', uiDensity: 'comfortable', csrfToken: 'tok', _locals: {} });
const ids = (html) => [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

test('the sender page renders every state in Dark, Light and Sand, with the elements the client script drives', async () => {
    const { senderLocals } = await import('../dashboard/routes/vault-inbound.js');
    const link = { ...linkRow(T_ACTIVE), label: 'For <Sam>' };
    for (const theme of ['dark', 'light', 'sand']) {
        const ok = engine.renderFile(path.join(views, 'vault-in.ejs'), { ...themed(theme),
            ...senderLocals({ token: T_ACTIVE, link, state: 'ok', mode: 'new', remainingBytes: 300 * GiB, chunkBytes: 16 * MiB }) });
        assert.match(ok, new RegExp(`<html[^>]*data-theme="${theme}"`));
        assert.match(ok, /<script type="module" src="\/js\/vault-in\.js(\?v=[^"]*)?"><\/script>/);
        for (const id of ['vin', 'vin-config', 'vin-drop', 'vin-file', 'vin-resume', 'vin-progress', 'vin-name', 'vin-bar', 'vin-fill',
            'vin-bytes', 'vin-speed', 'vin-eta', 'vin-state', 'vin-msg', 'vin-files']) {
            assert.ok(ids(ok).includes(id), `${theme}: #${id}`);
        }
        const dup = ids(ok).filter((x, i, a) => a.indexOf(x) !== i);
        assert.deepEqual(dup, [], 'ids unique');
        assert.equal((ok.match(/<h1\b/g) || []).length, 1, 'one h1');
        assert.ok(ok.includes('For &lt;Sam&gt;'), 'the label is escaped');
        assert.match(ok, /<input[^>]*id="vin-file"[^>]*multiple/, 'many files when max_files is not 1');
        const cfg = JSON.parse(ok.match(/<script type="application\/json" id="vin-config">([\s\S]*?)<\/script>/)[1]);
        assert.deepEqual(cfg.copy, {
            uploading: 'Uploading',
            paused_offline: "Paused: the recipient's computer is offline (it will continue by itself)",
            paused_retry: 'Paused: retrying',
            done: 'Done',
        });
        assert.equal(cfg.api, `/vault/in/${T_ACTIVE}/api`);
        assert.deepEqual([cfg.mode, cfg.maxFiles, cfg.remainingBytes, cfg.chunkBytes], ['new', null, 300 * GiB, 16 * MiB]);
        assert.match(cfg.linkKey, /^[0-9a-f]{16}$/);

        const one = engine.renderFile(path.join(views, 'vault-in.ejs'), { ...themed(theme),
            ...senderLocals({ token: T_ACTIVE, link: { ...link, max_files: 1 }, state: 'ok', mode: 'resume', remainingBytes: 0, chunkBytes: 16 * MiB }) });
        assert.doesNotMatch(one, /<input[^>]*id="vin-file"[^>]*multiple/, 'one file only');

        const locked = engine.renderFile(path.join(views, 'vault-in.ejs'), { ...themed(theme),
            ...senderLocals({ token: T_PASS, link, state: 'locked', error: 'Wrong password.' }) });
        assert.match(locked, new RegExp(`<form method="POST" action="/vault/in/${T_PASS}/unlock"`));
        assert.match(locked, /type="password" name="password"/);
        assert.ok(locked.includes('Wrong password.'));
        assert.doesNotMatch(locked, /vault-in\.js/, 'no upload script before unlocking');
        for (const st of ['notfound', 'expired', 'used']) {
            const html = engine.renderFile(path.join(views, 'vault-in.ejs'), { ...themed(theme), ...senderLocals({ token: '', link: null, state: st }) });
            assert.equal((html.match(/<h1\b/g) || []).length, 1, st);
            assert.doesNotMatch(html, /vault-in\.js/, st);
        }
    }
    const config = JSON.stringify(senderLocals({ token: T_ACTIVE, link: { ...link, label: '</script><b>' }, state: 'ok', mode: 'new', remainingBytes: 1, chunkBytes: 1 }));
    assert.ok(config.length > 0);
    const html = engine.renderFile(path.join(views, 'vault-in.ejs'), { ...themed('dark'),
        ...senderLocals({ token: T_ACTIVE, link: { ...link, label: '</script><b>' }, state: 'ok', mode: 'new', remainingBytes: 1, chunkBytes: 1 }) });
    assert.doesNotMatch(html.match(/id="vin-config">([\s\S]*?)<\/script>/)[1], /<\//, 'the page JSON cannot close its script');
});

test('the vault page shows "Send to my PC" to the owner only, in Dark, Light and Sand', () => {
    const config = { maxFileBytes: 5 * GiB, maxTotalBytes: 30 * GiB, chunkBytes: 16 * MiB, retentionMinutes: 43200, maxShareDays: 30 };
    for (const theme of ['dark', 'light', 'sand']) {
        const render = (isOwner, id) => engine.renderFile(path.join(views, 'vault.ejs'), { ...themed(theme),
            user: { id, username: 'u', avatar: null }, isOwner, config,
            userPrefs: { pinnedPages: [], recentPages: [], siteStyle: 'cards', theme, dashboardLayout: 'grid', density: 'comfortable' } });
        const owner = render(true, OWNER);
        for (const id of ['inbound-card', 'inbound-receiver', 'inbound-label', 'inbound-max', 'inbound-days', 'inbound-password',
            'inbound-one', 'inbound-create', 'inbound-result', 'inbound-links', 'inbound-uploads']) {
            assert.ok(ids(owner).includes(id), `${theme}: #${id}`);
        }
        assert.deepEqual(ids(owner).filter((x, i, a) => a.indexOf(x) !== i), [], 'ids unique');
        for (const f of ['inbound-label', 'inbound-max', 'inbound-days', 'inbound-password', 'inbound-one']) {
            assert.match(owner, new RegExp(`<label[^>]*>[\\s\\S]{0,200}id="${f}"|for="${f}"`), `#${f} has a label`);
        }
        // The label is public: it is the sender page's title and the PC folder name, and the form says so.
        assert.match(owner, /<span>Title the sender sees<\/span>\s*<input[^>]*id="inbound-label"[^>]*placeholder="e\.g\. Footage for Dylan"/);
        assert.match(owner, /id="inbound-label-hint">Shown on the upload page, and used as the folder name on your PC\.</);
        assert.doesNotMatch(owner, /for your own reference<\/span>\s*<input[^>]*id="inbound-label"/);
        const bear = render(false, BEAR);
        assert.doesNotMatch(bear, /inbound-card|Send to my PC|\/vault\/api\/inbound/, 'nothing of it for a member');
    }
});

test('server.js mounts the router after the vault router and exempts /vault/in/ from CSRF and the page limiter', () => {
    const src = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
    assert.match(src, /import\('\.\/routes\/vault\.js'\)[\s\S]{0,600}import\('\.\/routes\/vault-inbound\.js'\)/);
    const ignore = src.slice(src.indexOf('ignorePaths: ['), src.indexOf(']', src.indexOf('ignorePaths: [')));
    assert.match(ignore, /'\/vault\/in\/'/);
    assert.match(src, /globalLimiter[\s\S]{0,2500}\\\/vault\\\/in\\\//, 'the global per-IP limiter skips the sender API');
    assert.ok(fs.readFileSync(path.join(root, 'tests/ci-list.txt'), 'utf8').includes('tests/vault-inbound-routes.test.js'));
});
