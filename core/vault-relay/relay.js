/*
 * Vault relay (send-to-my-PC upload links, docs/superpowers/specs/2026-11-29-vault-desktop-tier-design.md): the hand-off
 * point between the dashboard and the owner's PC. A small Express app inside CertiFriedUtility on 127.0.0.1 only
 * (VAULT_RELAY_PORT, default 4652), the same pattern as core/highlights/worker-api.js. The PC's receiver reaches it
 * through its own SSH local forward (PC 127.0.0.1:18652 -> server 127.0.0.1:4652) and long-polls it for jobs; the
 * dashboard instances (2 pm2 cluster workers) call it through core/vault-relay/client.js.
 *
 * A chunk body is never written to server disk and never buffered whole: the dashboard's PUT stays paused until the
 * receiver asks for the body, then it is piped straight into the receiver's GET. The PUT is answered only after the
 * receiver has written the bytes and acknowledged them; only then does received_bytes advance.
 *
 * Auth: "Authorization: Bearer <VAULT_RELAY_TOKEN>" (constant-time, at least 32 chars) on every call, loopback only.
 *
 * Receiver side
 *   POST /receiver/hello       { folderBytes, freeBytes, parts: [{ uploadId, length }] } -> { reconcile: [{ uploadId, truncateTo }] }
 *                              A new receiver session: jobs handed to the previous session are failed. For each .part:
 *                              disk longer than the DB -> truncate to the DB; shorter -> the DB drops to the disk length.
 *                              A .part of an abandoned upload gets a delete job.
 *   GET  /receiver/next?wait=25  long-poll -> 204 | { jobId, type: 'chunk'|'finalize'|'delete', uploadId, folder, name,
 *                              offset, length, sha256 (chunk) | size (finalize) }. ?folderBytes=&freeBytes= refresh the report.
 *   GET  /receiver/body/:jobId   the chunk bytes (application/octet-stream, Content-Length = length), once.
 *   POST /receiver/ack/:jobId    { ok: true, partLength, finalName? } | { ok: false, code, partLength }
 *                              -> { ok: true, truncateTo? }   truncateTo: the .part is longer than the DB, cut it back.
 *                              A job that already ended (timed out, owner live, dashboard gone) -> 410 { ignored: true,
 *                              truncateTo? }; a late finalize ack still marks the upload done (the file was renamed).
 *                              A second ack while the first is still being recorded -> 409.
 *                              A refused finalize whose .part is shorter than the size lowers received_bytes to it
 *                              (409 { offset } to the dashboard), so the sender resends the tail instead of looping.
 * Dashboard side
 *   GET  /relay/status           { online, live, folderBytes, freeBytes, reportedAt }   online: the receiver was seen
 *                              within 40 s (or is waiting on a long-poll, or is fetching a body).
 *   PUT  /relay/chunk/:uploadId  X-Offset, X-Chunk-Sha256 (optional, hex), Content-Length, raw body. With "Expect:
 *                              100-continue" (client.js) the 100 is sent only when the receiver fetches the body.
 *                              -> 200 { offset } | 409 { offset } | 503 { reason: offline|live|busy } | 502 { reason: write_failed }
 *                              | 400/404/411/413 { reason }
 *   POST /relay/finalize/:uploadId -> 200 { finalName, recorded? } | 409 { offset } | 503 { reason } | 502 { reason } | 404
 *                              recorded: true when THIS call moved the upload to done and the dashboard is told so: the
 *                              dashboard writes the inbound_done audit row then. When the done comes from a late ack
 *                              nobody hears, onEvent gets { type: 'inbound_done', late: true } and the audit is written
 *                              there (core/vault-relay/index.js): exactly one audit row per finished upload.
 *   POST /relay/abandon/:uploadId  marks it abandoned, queues a delete job for its .part -> 202 { queued }
 *
 * Rules: up to 8 chunks in flight per upload (a pipeline: the page keeps 3 to 6 slices going, so no round trip sits
 * between two slices), or one finalize; at most 12 chunk jobs at once across all uploads (more -> 503 busy; the PC
 * receiver has as many slots). The chunks of one
 * upload form a chain in offset order. A chunk may arrive before the one in front of it (two dashboard workers, HTTP/2
 * streams): it waits "parked" and is handed to the receiver only once it joins up with received_bytes (or with the
 * chunk in front of it), so the receiver always gets one upload's chunks in offset order. Only the chain's first chunk
 * can be acknowledged ok, and received_bytes then moves from exactly its offset to its end (store.setReceived with
 * { from }, a compare-and-set). When a chunk ends any other way, every chunk behind it in the chain ends too, 409 with
 * where the upload stands: they can no longer join up. A chain's start is never below where the upload's last chain
 * ended (kept fetchMs + ackMs: a DB read racing the last ack is stale), and a truncateTo sent to the PC is always the
 * DB's received_bytes read at that moment, only when the .part is longer: confirmed bytes are never cut. A chunk already queued may wait for the receiver as long as the
 * chunks in front of it keep moving bytes; otherwise a chunk the receiver does not fetch within 30 s (a parked one: whose
 * gap is not filled within 30 s, 409), whose body moves no byte for 60 s, or that is not acked
 * within 120 s of its last byte, ends 503 offline and nothing advances. The body runs at the SENDER's upload speed
 * (nginx and cf-edge do not buffer it), so no timer covers the whole transfer: a slow sender that keeps sending is
 * never cut off. Owner live (ownerLive(), cached 30 s, an error counts as live) -> 503 live without queueing,
 * and a pending chunk or finalize ends 503 live if the owner goes live meanwhile; an ownerLive() that does not answer within
 * 5 s counts as live too (logged once until it answers again). received_bytes advances only on an
 * ok ack whose partLength === offset + length after the whole body went out. inbound_started fires on the first
 * chunk's ack (offset 0), inbound_done on the finalize ack.
 *
 *   createVaultRelay({ store, ownerLive, token, logger, onEvent, onSeen, now, timeouts }) -> { app, listen(port), close(), state() }
 *   onSeen(): the receiver called (core/pc-helpers.js)
 *   store: { getInbound(id), setReceived(id, bytes, { from }?), markInboundDone(id, finalName), markAbandoned(id) }
 *   (core/vault-inbound.js). setReceived with `from` changes the row only while received_bytes is exactly `from`.
 */
import crypto from 'node:crypto';
import express from 'express';

export const RELAY_PORT_DEFAULT = 4652;
export const DEFAULT_TIMEOUTS = Object.freeze({
    fetchMs: 30_000,       // the receiver must take the job (and, for a chunk, start fetching its body) within this
    idleMs: 60_000,        // a chunk body (or the drain of one) that moves no byte for this long is given up
    ackMs: 120_000,        // the receiver acknowledges within this after the last byte (a finalize: after taking it)
    onlineMs: 40_000,      // "online" = the receiver was seen within this
    liveCacheMs: 30_000,   // ownerLive() answer is reused this long
    liveQueryMs: 5_000,    // an ownerLive() slower than this counts as live (fail safe)
    liveCheckMs: 5_000,    // how often a pending job looks at the (cached) live state
    pollMaxMs: 25_000,     // longest long-poll
});
export const MAX_CHUNK_JOBS = 12;     // across all uploads (= the receiver's slots, vault-receiver.ps1 $MaxParallel)
export const MAX_UPLOAD_CHUNKS = 8;   // per upload: the page keeps up to 6 in flight (vault-in-core.js MAX_PARALLEL), spares for retries
const MAX_CHUNK_BYTES = 64 * 1024 * 1024;   // the dashboard sends 16 MB slices (VAULT_CHUNK_BYTES); Cloudflare caps at 100 MB
const MAX_PARTS = 2000;
const ID_RE = /^[0-9a-f]{32}$/;
const SHA_RE = /^[0-9a-f]{64}$/i;

const OFFLINE = { status: 503, body: { reason: 'offline' } };
// The sender's body stopped arriving (no byte for idleMs, nothing held back by the receiver): nothing is on the wire to
// drain, so the dashboard is answered at once and the connection closed.
const STALLED = { status: 503, body: { reason: 'offline' }, now: true };
const LIVE = { status: 503, body: { reason: 'live' } };
const BUSY = { status: 503, body: { reason: 'busy' } };
const WRITE_FAILED = { status: 502, body: { reason: 'write_failed' } };

/** A byte count from the PC: a finite, non-negative number (JSON) or a string of digits. Anything else -> null. */
export function byteCount(v) {
    let n = null;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^\d{1,16}$/.test(v)) n = Number(v);
    if (n === null || !Number.isFinite(n) || n < 0) return null;
    n = Math.floor(n);
    return Number.isSafeInteger(n) ? n : null;
}

/** A byte offset or length from the PC: like byteCount, but a whole number only (1.5 is refused, not rounded). */
export function exactCount(v) {
    const n = byteCount(v);
    return n !== null && Number(v) === n ? n : null;
}

const headerInt = (v) => (typeof v === 'string' && /^\d{1,16}$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null);

function validFinalName(v) {
    return typeof v === 'string' && v.length > 0 && v.length <= 255 && !/[\x00-\x1f\x7f]/.test(v);
}

export function createVaultRelay({
    store, ownerLive = null, token = process.env.VAULT_RELAY_TOKEN, logger = null, onEvent = null, onSeen = () => {},
    now = () => Date.now(), timeouts = {},
} = {}) {
    const T = { ...DEFAULT_TIMEOUTS, ...timeouts };
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[VaultRelay] ${msg}`, meta); } catch { /* ignore */ } };
    const emit = (type, upload, extra = {}) => {
        try {
            const r = onEvent?.({ type, upload, ...extra });
            if (r && typeof r.catch === 'function') r.catch((err) => log('warn', 'event handler failed', { type, error: err?.message }));
        } catch (err) { log('warn', 'event handler failed', { type, error: err?.message }); }
    };
    const later = (ms, fn) => { const t = setTimeout(fn, ms); t.unref?.(); return t; };

    // ---- state -----------------------------------------------------------------------------------------------
    const jobs = new Map();          // jobId -> job (every job not yet finished)
    const queue = [];                // jobs waiting for the receiver to take them
    const waiters = [];              // held long-polls: { res, timer }
    // uploadId -> { base, jobs, progressAt }: the upload's chunk jobs in offset order. base = where the first one must
    // start (received_bytes as the relay last read or wrote it); progressAt = when a body byte of this upload last moved.
    const chains = new Map();
    const finals = new Map();        // uploadId -> finalize job (only when no chunk is in flight)
    // uploadId -> { base, at }: where an emptied chain stood when its last chunk ended. A PUT whose DB read started before
    // that chunk landed would otherwise start a new chain from a stale, lower received_bytes (a resend of a landed slice
    // handed to the PC, or the next slice parked for nothing). Kept fetchMs + ackMs; the chain start is max(it, DB).
    const ends = new Map();
    const pendingDeletes = new Map();// uploadId -> delete job
    const tombstones = new Map();    // jobId -> { type, uploadId, offset, row, at }: ended jobs, so a late ack is answered
    const started = new Set();       // uploads whose inbound_started already fired in this process
    let report = { folderBytes: null, freeBytes: null, reportedAt: null };
    let lastSeenAt = -Infinity;
    let activeFetches = 0;
    let closed = false;
    let liveCache = { at: -Infinity, value: true, pending: null };
    let liveTrouble = false;   // ownerLive() failed or timed out, and that was logged; reset by an answer

    const seen = () => { lastSeenAt = now(); void onSeen(); };
    const isOnline = () => !closed && (now() - lastSeenAt <= T.onlineMs || waiters.length > 0 || activeFetches > 0);
    const chunkJobs = () => { let n = 0; for (const c of chains.values()) n += c.jobs.length; return n; };
    const busyUpload = (id) => chains.has(id) || finals.has(id);
    const jobsOf = (id) => [...(chains.get(id)?.jobs || []), ...(finals.has(id) ? [finals.get(id)] : [])];

    function liveNow() {
        if (now() - liveCache.at < T.liveCacheMs) return Promise.resolve(liveCache.value);
        if (!liveCache.pending) {
            liveCache.pending = (async () => {
                let v = true;
                const SLOW = Symbol('slow');
                let timer = null;
                try {
                    if (typeof ownerLive === 'function') {
                        const r = await Promise.race([
                            Promise.resolve().then(() => ownerLive()),
                            new Promise((resolve) => { timer = later(T.liveQueryMs, () => resolve(SLOW)); }),
                        ]);
                        if (r === SLOW) {
                            if (!liveTrouble) log('warn', `ownerLive() did not answer within ${T.liveQueryMs} ms: treated as live (nothing moves) until it does`);
                            liveTrouble = true;
                        } else {
                            v = r !== false;
                            liveTrouble = false;
                        }
                    }
                } catch (err) {
                    if (!liveTrouble) log('warn', 'ownerLive() failed: treated as live (nothing moves) until it answers', { error: err?.message });
                    liveTrouble = true;
                    v = true;
                } finally { clearTimeout(timer); }
                liveCache = { at: now(), value: v, pending: null };
                return v;
            })();
        }
        return liveCache.pending;
    }

    function takeReport(folderBytes, freeBytes) {
        const f = byteCount(folderBytes);
        const fr = byteCount(freeBytes);
        if (f === null && fr === null) return;
        report = {
            folderBytes: f === null ? report.folderBytes : f,
            freeBytes: fr === null ? report.freeBytes : fr,
            reportedAt: new Date(now()).toISOString(),
        };
    }

    function tombstone(job) {
        if (job.type === 'delete') return;
        tombstones.set(job.jobId, { type: job.type, uploadId: job.uploadId, offset: job.offset, row: job.row, at: now() });
        const cutoff = now() - 2 * (T.fetchMs + T.ackMs);
        for (const [id, t] of tombstones) {
            if (tombstones.size <= 200 && t.at >= cutoff) break;
            tombstones.delete(id);
        }
    }

    function clearTimers(job) {
        clearTimeout(job.fetchTimer); clearTimeout(job.idleTimer); clearTimeout(job.ackTimer); clearInterval(job.liveTimer);
        job.fetchTimer = job.idleTimer = job.ackTimer = job.liveTimer = null;
    }

    /** End a job once: drop it everywhere, cut a body transfer still running, answer the dashboard with `result`. */
    function finish(job, result) {
        if (job.finished) return false;
        job.finished = true;
        clearTimers(job);
        jobs.delete(job.jobId);
        const qi = queue.indexOf(job);
        if (qi >= 0) queue.splice(qi, 1);
        if (finals.get(job.uploadId) === job) finals.delete(job.uploadId);
        if (pendingDeletes.get(job.uploadId) === job) pendingDeletes.delete(job.uploadId);
        const behind = job.type === 'chunk' ? unchain(job, result) : [];
        // Unhook the body route from the dashboard's request first: its onData / close handlers would pause the request
        // again and stall the drain answer() starts, so the dashboard would never get its answer.
        try { job.detachBody?.(); } catch { /* not fetching */ }
        if (job.bodyRes && !job.bodyRes.writableFinished) { try { job.bodyRes.destroy(); } catch { /* gone */ } }
        tombstone(job);
        if (result && job.answer) job.answer(result.status, result.body, result);
        // The chunks behind one that did not land can no longer join up with received_bytes.
        for (const j of behind) finish(j, { status: 409, body: { offset: chains.get(job.uploadId)?.base ?? job.base } });
        return true;
    }

    /**
     * Take a finished chunk out of its chain. Ok (200): the chain now starts at its end, and the next chunk is already
     * queued. Anything else: received_bytes did not move past it (a 409 says where it stands now), so the chunks behind
     * it are returned, to be ended. Promotes parked chunks that join up now.
     */
    function unchain(job, result) {
        const c = chains.get(job.uploadId);
        const i = c ? c.jobs.indexOf(job) : -1;
        if (i < 0) return [];
        c.jobs.splice(i, 1);
        let behind = [];
        if (result?.status === 200) c.base = job.offset + job.length;
        else {
            if (result?.status === 409 && Number.isSafeInteger(result.body?.offset)) c.base = result.body.offset;
            behind = c.jobs.filter((j) => j.offset > job.offset);
        }
        job.base = c.base;
        if (!c.jobs.length) { chains.delete(job.uploadId); remember(job.uploadId, c.base); }
        else if (!behind.length) {
            promote(c);
            // The next one is first in line now: a full fetchMs for the receiver to come back for it.
            const next = c.jobs[0];
            if (result?.status === 200 && next.state === 'queued' && next.fetchTimer) { clearTimeout(next.fetchTimer); armFetch(next); }
        }
        return behind;
    }

    function remember(uploadId, base) {
        ends.set(uploadId, { base, at: now() });
        if (ends.size > 200) for (const [id, e] of ends) if (now() - e.at >= T.fetchMs + T.ackMs) ends.delete(id);
    }
    /** received_bytes as last read, never below where this upload's last chain (recently) ended. */
    function startOf(uploadId, db) {
        const e = ends.get(uploadId);
        return e && now() - e.at < T.fetchMs + T.ackMs ? Math.max(db, e.base) : db;
    }
    /**
     * What to tell the PC to cut its .part back to after a chunk that did not land: the received_bytes the DB holds NOW
     * (a fresh read), and only when the .part is longer than that. Never a job's own offset blindly: a job cut for a
     * stale offset would cut confirmed bytes. A failed read cuts nothing (hello reconciles later).
     */
    async function cutBack(uploadId, partLength) {
        if (partLength === null || partLength === undefined) return {};
        const row = await store.getInbound(uploadId).catch(() => null);
        const db = Number(row?.received_bytes);
        if (row?.status !== 'uploading' || !Number.isFinite(db) || partLength <= db) return {};
        return { truncateTo: db };
    }

    /** Queue, in offset order, every parked chunk that joins up with the chain's start or the chunk in front of it. */
    function promote(c) {
        let expect = c.base;
        for (const j of c.jobs) {
            if (j.offset !== expect) break;
            if (j.state === 'parked') { j.state = 'queued'; enqueue(j); }
            expect = j.offset + j.length;
        }
    }

    /**
     * A chunk's wait for the receiver to take and fetch it: fetchMs, re-armed while a chunk in front of it in the same
     * upload is in the receiver's hands (handed out, its body moving, or being written and acked; each of those has its
     * own time limit, and if it fails the chunks behind it end 409) or moved a body byte within fetchMs. It is queued
     * behind them, not lost. When the one in front lands, it gets a fresh fetchMs (unchain). A parked chunk whose gap
     * was never filled ends 409.
     */
    function armFetch(job) {
        job.fetchTimer = later(T.fetchMs, () => {
            job.fetchTimer = null;
            if (job.finished) return;
            const c = chains.get(job.uploadId);
            const ahead = c ? c.jobs.slice(0, Math.max(0, c.jobs.indexOf(job))) : [];
            const frontTaken = ahead.some((j) => !j.finished && (j.state === 'sent' || j.state === 'fetching' || j.state === 'acking'));
            if (job.state !== 'parked' && c && c.jobs[0] !== job && (frontTaken || now() - c.progressAt < T.fetchMs)) { armFetch(job); return; }
            finish(job, job.state === 'parked' ? { status: 409, body: { offset: c ? c.base : job.offset } } : OFFLINE);
        });
    }

    function newJob(type, fields) {
        const job = { jobId: crypto.randomBytes(16).toString('hex'), type, state: 'queued', finished: false, createdAt: now(), ...fields };
        jobs.set(job.jobId, job);
        return job;
    }

    function view(job) {
        const v = { jobId: job.jobId, type: job.type, uploadId: job.uploadId, folder: job.folder, name: job.name };
        if (job.type === 'chunk') Object.assign(v, { offset: job.offset, length: job.length, sha256: job.sha256 });
        if (job.type === 'finalize') v.size = job.size;
        return v;
    }

    function handOut(job, res) {
        job.state = 'sent';
        if (job.type !== 'chunk') {
            clearTimeout(job.fetchTimer);
            job.fetchTimer = null;
            job.ackTimer = later(T.ackMs, () => {
                if (job.type === 'delete') log('info', 'delete job not acknowledged', { uploadId: job.uploadId });
                finish(job, OFFLINE);
            });
        }
        res.json(view(job));
    }

    function dispatch() {
        while (queue.length && waiters.length) {
            const w = waiters.shift();
            clearTimeout(w.timer);
            if (w.res.writableEnded || w.res.destroyed) continue;
            handOut(queue.shift(), w.res);
        }
    }

    function enqueue(job) {
        queue.push(job);
        dispatch();
    }

    /** Pending chunk and finalize jobs end 503 live when the owner goes live meanwhile. */
    function watchLive(job) {
        job.liveTimer = setInterval(() => {
            liveNow().then((live) => { if (live && !job.finished && job.state !== 'acking') finish(job, LIVE); }).catch(() => {});
        }, T.liveCheckMs);
        job.liveTimer.unref?.();
    }

    function queueDelete(row) {
        if (pendingDeletes.has(row.upload_id)) return pendingDeletes.get(row.upload_id);
        const job = newJob('delete', { uploadId: row.upload_id, folder: row.folder, name: row.original_name });
        pendingDeletes.set(row.upload_id, job);
        enqueue(job);
        return job;
    }

    /** heard: the dashboard is still waiting for this answer (it writes the audit row); else onEvent gets late: true. */
    async function completeFinalize(uploadId, finalName, row, { heard = false } = {}) {
        let ok = false;
        try { ok = await store.markInboundDone(uploadId, finalName); } catch (err) { log('warn', 'markInboundDone failed', { uploadId, error: err?.message }); return { ok: false }; }
        if (ok) {
            started.delete(uploadId);
            const fresh = await store.getInbound(uploadId).catch(() => null);
            emit('inbound_done', fresh || { ...row, status: 'done', final_name: finalName }, { late: !heard });
            return { ok: true, finalName: fresh?.final_name || finalName, recorded: heard };
        }
        const cur = await store.getInbound(uploadId).catch(() => null);
        if (cur?.status === 'done') return { ok: true, finalName: cur.final_name, recorded: false };
        return { ok: false };
    }

    // ---- app -------------------------------------------------------------------------------------------------
    const app = express();
    app.disable('x-powered-by');
    app.set('etag', false);
    const tokenBuf = token ? Buffer.from(String(token)) : null;
    const usable = !!tokenBuf && tokenBuf.length >= 32;
    const bearerOk = (req) => {
        if (!usable) return false;
        const h = String(req.get('authorization') || '');
        const got = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
        return got.length === tokenBuf.length && crypto.timingSafeEqual(got, tokenBuf);
    };
    app.use((req, res, next) => {
        const ip = req.socket.remoteAddress || '';
        if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(ip)) return res.status(403).json({ error: 'loopback only' });
        if (!bearerOk(req)) return res.status(401).json({ error: 'unauthorised' });
        res.set('Cache-Control', 'no-store');
        // "Expect: 100-continue" (client.js sends it with a chunk): a chunk's body is only asked for once the receiver
        // fetches it (GET /receiver/body), so a refusal before that never has a body on the wire. Everything else goes on.
        if (req.expectsContinue && !(req.method === 'PUT' && req.path.startsWith('/relay/chunk/'))) { req.continued = true; res.writeContinue(); }
        return next();
    });
    const jsonSmall = express.json({ limit: '16kb' });
    const jsonHello = express.json({ limit: '512kb' });
    const wrap = (fn) => async (req, res) => {
        try { await fn(req, res); } catch (err) {
            log('warn', 'call failed', { path: req.path, error: err?.message });
            if (!res.headersSent) res.status(500).json({ error: 'server error' });
        }
    };

    // -- receiver --
    app.post('/receiver/hello', jsonHello, wrap(async (req, res) => {
        seen();
        const b = req.body || {};
        takeReport(b.folderBytes, b.freeBytes);
        // A new session: whatever was handed to the previous one will never be acknowledged.
        for (const job of [...jobs.values()]) {
            if (job.state === 'queued' || job.state === 'parked' || job.state === 'acking' || job.finished) continue;
            if (job.type === 'delete') {
                clearTimers(job);
                job.state = 'queued';
                queue.push(job);
            } else {
                finish(job, OFFLINE);
            }
        }
        const reconcile = [];
        const parts = Array.isArray(b.parts) ? b.parts.slice(0, MAX_PARTS) : [];
        for (const p of parts) {
            const id = typeof p?.uploadId === 'string' ? p.uploadId : '';
            const len = exactCount(p?.length);
            if (!ID_RE.test(id) || len === null) continue;
            const row = await store.getInbound(id);
            if (!row) continue;
            if (row.status === 'abandoned') { queueDelete(row); continue; }
            if (row.status !== 'uploading') continue;
            const db = Number(row.received_bytes) || 0;
            if (len > db) reconcile.push({ uploadId: id, truncateTo: db });
            else if (len < db) {
                await store.setReceived(id, len);   // never splice: the sender resends from the disk length
                ends.delete(id);
                // Chunks still waiting for this upload were cut for the old offset: they can no longer join up.
                for (const j of [...(chains.get(id)?.jobs || [])].reverse()) finish(j, { status: 409, body: { offset: len } });
            }
        }
        dispatch();
        res.json({ reconcile });
    }));

    app.get('/receiver/next', (req, res) => {
        seen();
        takeReport(req.query.folderBytes, req.query.freeBytes);
        if (closed) return res.status(204).end();
        const job = queue.shift();
        if (job) return handOut(job, res);
        const secs = headerInt(String(req.query.wait ?? '25'));
        const waitMs = Math.min(T.pollMaxMs, Math.min(secs === null ? 25 : secs, 25) * 1000);
        if (waitMs <= 0) return res.status(204).end();
        const w = { res, timer: null };
        w.timer = later(waitMs, () => {
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
            seen();
            if (!res.writableEnded) res.status(204).end();
        });
        waiters.push(w);
        res.on('close', () => {
            clearTimeout(w.timer);
            const i = waiters.indexOf(w);
            if (i >= 0) waiters.splice(i, 1);
        });
    });

    app.get('/receiver/body/:jobId', (req, res) => {
        seen();
        const job = jobs.get(req.params.jobId);
        if (!job || job.type !== 'chunk') return res.status(404).json({ error: 'unknown job' });
        if (job.state !== 'sent') return res.status(409).json({ error: 'body not available' });
        job.state = 'fetching';
        clearTimeout(job.fetchTimer);
        job.fetchTimer = null;
        job.bodyRes = res;
        activeFetches++;
        const src = job.req;
        let sent = 0;
        // No timer over the whole body: it moves at the sender's speed. Only "no byte for idleMs" ends it. Held = the
        // receiver is not reading (backpressure), so the sender's bytes are still coming and the answer must drain them;
        // otherwise the sender itself went quiet and is answered at once.
        let held = false;
        const idle = () => {
            clearTimeout(job.idleTimer);
            job.idleTimer = later(T.idleMs, () => {
                log('info', 'chunk body stalled', { uploadId: job.uploadId, offset: job.offset, sent, length: job.length, held });
                finish(job, held ? OFFLINE : STALLED);
            });
        };
        const cleanup = () => {
            src.off('data', onData); src.off('end', onEnd); src.off('error', onGone); src.off('close', onClose);
            res.off('drain', onDrain);
        };
        const chain = chains.get(job.uploadId);
        const onData = (buf) => {
            if (job.finished) return;
            sent += buf.length;
            if (chain) chain.progressAt = now();
            idle();
            if (!res.write(buf)) { held = true; src.pause(); }
        };
        job.detachBody = cleanup;
        const onDrain = () => { if (!job.finished) { held = false; idle(); src.resume(); } };
        const onEnd = () => {
            cleanup();
            clearTimeout(job.idleTimer);
            job.idleTimer = null;
            if (sent === job.length) {
                job.bodyDone = true;
                // From the last byte: the receiver flushes the chunk to disk and acknowledges it.
                job.ackTimer = later(T.ackMs, () => finish(job, OFFLINE));
                res.end();
            } else { res.destroy(); finish(job, null); }
        };
        idle();
        const onGone = () => { cleanup(); res.destroy(); finish(job, null); };   // the dashboard's request went away
        const onClose = () => { if (!src.complete) onGone(); };
        res.on('close', () => {
            activeFetches--;
            seen();
            if (!res.writableFinished && !job.finished) {   // the receiver dropped the fetch
                cleanup();
                src.pause();
                finish(job, OFFLINE);
            }
        });
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(job.length) });
        res.on('drain', onDrain);
        src.on('data', onData);
        src.on('end', onEnd);
        src.on('error', onGone);
        src.on('close', onClose);
        if (src.expectsContinue && !src.continued) { src.continued = true; job.dashRes.writeContinue(); }
        src.resume();
    });

    app.post('/receiver/ack/:jobId', jsonSmall, wrap(async (req, res) => {
        seen();
        const b = req.body || {};
        const ok = b.ok === true;
        const partLength = exactCount(b.partLength);
        const job = jobs.get(req.params.jobId);
        if (!job) {
            const t = tombstones.get(req.params.jobId);
            if (!t) return res.status(404).json({ error: 'unknown job' });
            if (t.type === 'finalize' && ok && validFinalName(b.finalName)) {
                tombstones.delete(req.params.jobId);
                const r = await completeFinalize(t.uploadId, b.finalName, t.row);
                return res.status(410).json({ ignored: false, done: r.ok });
            }
            const out = { ignored: true };
            if (t.type === 'chunk') Object.assign(out, await cutBack(t.uploadId, partLength));
            return res.status(410).json(out);
        }
        if (job.state === 'queued' || job.state === 'parked') return res.status(409).json({ error: 'job not taken' });
        // A repeat while the first ack is still being recorded (a retry after a slow answer): never record twice.
        if (job.state === 'acking') return res.status(409).json({ error: 'ack in progress' });

        if (job.type === 'delete') {
            finish(job, null);
            return res.json({ ok: true });
        }

        // A chunk is acknowledged in offset order: only the first of its upload's chain can land. An ok ack for one
        // behind it changes nothing (409); a refusal of one behind it ends it (and the ones behind that), with no
        // change to received_bytes: that is the first chunk's to decide.
        if (job.type === 'chunk') {
            const c = chains.get(job.uploadId);
            if (c && c.jobs[0] !== job) {
                // An ok ack for one behind the first means the PC wrote past a chunk that has not landed: it ends (with
                // the ones behind it) and the .part goes back to the chain's start, which is never below the DB.
                const base = c.base;
                finish(job, WRITE_FAILED);
                if (ok) return res.status(409).json({ error: 'not the next chunk', ...(partLength !== null && partLength > base ? { truncateTo: base } : {}) });
                return res.json({ ok: true });
            }
        }

        // Once acking starts, no timer or live check may end the job underneath the store update.
        job.state = 'acking';
        clearTimers(job);

        if (job.type === 'finalize') {
            if (ok && validFinalName(b.finalName)) {
                const heard = !!job.dashRes && !job.dashRes.destroyed && !job.dashRes.writableEnded;
                const r = await completeFinalize(job.uploadId, b.finalName, job.row, { heard });
                finish(job, r.ok ? { status: 200, body: r.recorded ? { finalName: r.finalName, recorded: true } : { finalName: r.finalName } } : WRITE_FAILED);
            } else if (!ok && partLength !== null && partLength < job.size) {
                // The .part is shorter than the DB says is done (lost bytes, a crash, no .part at all): the DB drops to
                // it and the sender resends from there. Without this, complete -> finalize -> refused would loop forever.
                let dropped = false;
                try { dropped = await store.setReceived(job.uploadId, partLength); } catch (err) { log('warn', 'setReceived failed', { uploadId: job.uploadId, error: err?.message }); }
                if (dropped) ends.delete(job.uploadId);
                if (dropped) log('info', 'finalize refused: the .part is short, the sender resends the rest', { uploadId: job.uploadId, partLength, size: job.size, code: String(b.code || '').slice(0, 40) });
                finish(job, dropped ? { status: 409, body: { offset: partLength } } : WRITE_FAILED);
            } else {
                finish(job, WRITE_FAILED);
            }
            return res.json({ ok: true });
        }

        // chunk
        const want = job.offset + job.length;
        if (ok && partLength === want && job.bodyDone) {
            let advanced = false;
            let threw = false;
            // From exactly its offset: never over a gap, never twice.
            try { advanced = await store.setReceived(job.uploadId, want, { from: job.offset }); } catch (err) { threw = true; log('warn', 'setReceived failed', { uploadId: job.uploadId, error: err?.message }); }
            if (advanced) {
                if (job.offset === 0 && !started.has(job.uploadId)) {
                    started.add(job.uploadId);
                    emit('inbound_started', { ...job.row, received_bytes: want });
                }
                finish(job, { status: 200, body: { offset: want } });
                return res.json({ ok: true });
            }
            finish(job, WRITE_FAILED);
            return res.json(threw ? { ok: true } : { ok: true, ...(await cutBack(job.uploadId, partLength)) });
        }
        if (partLength !== null && partLength < job.offset) {
            // The .part is shorter than the DB thinks: the DB drops to it and the sender resends from there.
            let dropped = false;
            try { dropped = await store.setReceived(job.uploadId, partLength); } catch (err) { log('warn', 'setReceived failed', { uploadId: job.uploadId, error: err?.message }); }
            finish(job, dropped ? { status: 409, body: { offset: partLength } } : WRITE_FAILED);
            return res.json({ ok: true });
        }
        finish(job, WRITE_FAILED);
        return res.json({ ok: true, ...(await cutBack(job.uploadId, partLength)) });
    }));

    // -- dashboard --
    app.get('/relay/status', wrap(async (req, res) => {
        const live = await liveNow();
        res.json({ online: isOnline(), live, folderBytes: report.folderBytes, freeBytes: report.freeBytes, reportedAt: report.reportedAt });
    }));

    app.put('/relay/chunk/:uploadId', wrap(async (req, res) => {
        // When to answer. The body has all arrived, or (Expect: 100-continue) it was never asked for: now. Otherwise part
        // of it is on the wire: read the rest away first and answer then. Answering while the client still writes lets
        // the server close a socket with unread data, which resets the connection, and the client (Windows at once,
        // Linux on a race) loses the answer and sees only ECONNRESET.
        // The drain is bounded: only a request whose Content-Length was checked (<= 64 MiB) gets one, and it ends when
        // no byte has come for idleMs (a slow client that keeps sending is drained to the end). A client that went
        // quiet is then answered with Connection: close and dropped: nothing of it is on the wire any more.
        // `now` (the sender's body already stalled for idleMs): answer at once the same way, without waiting again.
        let answering = false;
        const closeAfter = () => { res.set('Connection', 'close'); res.once('finish', () => { try { req.destroy(); } catch { /* gone */ } }); };
        const answer = (status, body, { now: atOnce = false } = {}) => {
            if (answering || res.headersSent || res.writableEnded || res.destroyed) return;
            answering = true;
            const send = () => { if (!res.headersSent && !res.writableEnded && !res.destroyed) res.status(status).json(body); };
            if (req.complete || (req.expectsContinue && !req.continued)) return send();
            if (atOnce) { closeAfter(); return send(); }
            let stop = null;
            const idle = () => {
                clearTimeout(stop);
                stop = later(T.idleMs, () => { req.off('data', idle); closeAfter(); send(); });
            };
            idle();
            req.on('data', idle);
            req.once('end', () => { clearTimeout(stop); send(); });
            req.once('close', () => clearTimeout(stop));
            req.resume();
            return undefined;
        };
        // Refusals decided before the length is known to be sane (bad id or offset, no Content-Length, over 64 MiB):
        // the body may be huge or endless, so never read it. Answer at once, close, and drop the request.
        const refuse = (status, body) => {
            if (answering || res.headersSent || res.writableEnded || res.destroyed) return;
            answering = true;
            res.set('Connection', 'close');
            res.once('finish', () => { try { req.destroy(); } catch { /* gone */ } });
            res.status(status).json(body);
        };
        const uploadId = req.params.uploadId;
        if (!ID_RE.test(uploadId)) return refuse(400, { reason: 'bad_upload_id' });
        const offset = headerInt(req.get('x-offset'));
        if (offset === null) return refuse(400, { reason: 'bad_offset' });
        const length = headerInt(req.get('content-length'));
        if (length === null) return refuse(411, { reason: 'length_required' });
        if (length <= 0) return refuse(400, { reason: 'empty' });
        if (length > MAX_CHUNK_BYTES) return refuse(413, { reason: 'too_large' });
        const shaHeader = req.get('x-chunk-sha256');
        if (shaHeader !== undefined && shaHeader !== '' && !SHA_RE.test(shaHeader)) return answer(400, { reason: 'bad_sha256' });
        const sha256 = shaHeader ? shaHeader.toLowerCase() : null;

        const full = () => finals.has(uploadId) || (chains.get(uploadId)?.jobs.length ?? 0) >= MAX_UPLOAD_CHUNKS || chunkJobs() >= MAX_CHUNK_JOBS;
        if (full()) return answer(BUSY.status, BUSY.body);
        if (await liveNow()) return answer(LIVE.status, LIVE.body);
        if (!isOnline()) return answer(OFFLINE.status, OFFLINE.body);
        const row = await store.getInbound(uploadId);
        if (!row || row.status !== 'uploading') return answer(404, { reason: 'unknown_upload' });
        const db = Number(row.received_bytes) || 0;
        // Where this chunk must fit: from received_bytes up to MAX_UPLOAD_CHUNKS chunks ahead (a pipelined sender).
        // Decided again after the awaits, against the chain as it is then.
        const at = () => chains.get(uploadId)?.base ?? startOf(uploadId, db);
        if (offset < at() || offset - at() >= MAX_UPLOAD_CHUNKS * MAX_CHUNK_BYTES) return answer(409, { offset: at() });
        if (offset + length > Number(row.size_bytes)) return answer(400, { reason: 'past_end' });
        // Re-check after the awaits: other PUTs may have claimed slots meanwhile.
        if (full()) return answer(BUSY.status, BUSY.body);
        let c = chains.get(uploadId);
        if (c) {
            const clash = c.jobs.find((j) => offset < j.offset + j.length && j.offset < offset + length);
            // The same slice again (a retry while the first is still pending): busy. An overlapping other one: 409.
            if (clash) return clash.offset === offset ? answer(BUSY.status, BUSY.body) : answer(409, { offset: c.base });
        }
        if (res.destroyed || req.socket?.destroyed) return undefined;   // the dashboard gave up during the checks

        const job = newJob('chunk', { uploadId, folder: row.folder, name: row.original_name, offset, length, sha256, req, dashRes: res, row, answer });
        job.state = 'parked';
        if (!c) { c = { base: startOf(uploadId, db), jobs: [], progressAt: -Infinity }; chains.set(uploadId, c); }
        const pos = c.jobs.findIndex((j) => j.offset > offset);
        if (pos < 0) c.jobs.push(job); else c.jobs.splice(pos, 0, job);
        armFetch(job);
        watchLive(job);
        res.on('close', () => { if (!res.writableEnded) finish(job, null); });   // the dashboard gave up
        promote(c);
        return undefined;
    }));

    app.post('/relay/finalize/:uploadId', wrap(async (req, res) => {
        const answer = (status, body) => { if (!res.headersSent && !res.destroyed) res.status(status).json(body); };
        const uploadId = req.params.uploadId;
        if (!ID_RE.test(uploadId)) return answer(400, { reason: 'bad_upload_id' });
        const row = await store.getInbound(uploadId);
        if (!row) return answer(404, { reason: 'unknown_upload' });
        if (row.status === 'done') return answer(200, { finalName: row.final_name });
        if (row.status !== 'uploading') return answer(404, { reason: 'unknown_upload' });
        const got = Number(row.received_bytes) || 0;
        if (got !== Number(row.size_bytes)) return answer(409, { offset: got });
        if (busyUpload(uploadId)) return answer(BUSY.status, BUSY.body);
        if (await liveNow()) return answer(LIVE.status, LIVE.body);
        if (!isOnline()) return answer(OFFLINE.status, OFFLINE.body);
        if (busyUpload(uploadId)) return answer(BUSY.status, BUSY.body);
        // Not cancelled when the dashboard gives up: once the receiver renames the file, its ack must still mark it done.
        const job = newJob('finalize', { uploadId, folder: row.folder, name: row.original_name, size: Number(row.size_bytes), row, answer, dashRes: res });
        finals.set(uploadId, job);
        job.fetchTimer = later(T.fetchMs, () => finish(job, OFFLINE));
        watchLive(job);
        enqueue(job);
        return undefined;
    }));

    app.post('/relay/abandon/:uploadId', wrap(async (req, res) => {
        const uploadId = req.params.uploadId;
        if (!ID_RE.test(uploadId)) return res.status(400).json({ reason: 'bad_upload_id' });
        let row = await store.getInbound(uploadId);
        if (!row) return res.status(404).json({ reason: 'unknown_upload' });
        if (row.status === 'done') return res.status(409).json({ reason: 'done' });
        if (row.status === 'uploading') {
            await store.markAbandoned(uploadId);
            row = (await store.getInbound(uploadId)) || row;
        }
        if (row.status !== 'abandoned') return res.status(409).json({ reason: row.status });
        for (const pending of jobsOf(uploadId).reverse()) finish(pending, { status: 404, body: { reason: 'unknown_upload' } });
        ends.delete(uploadId);
        queueDelete(row);
        return res.status(202).json({ queued: true });
    }));

    app.use((req, res) => res.status(404).json({ error: 'not found' }));
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => { if (!res.headersSent) res.status(err?.status === 413 ? 413 : 400).json({ error: 'bad request' }); });

    // ---- cleanup sweep ---------------------------------------------------------------------------------------
    // Uploads untouched for the abandon window (store.staleInbound) are marked abandoned and get one delete job for
    // their .part, exactly as POST /relay/abandon does. Never throws; an upload with a chunk in flight is skipped.
    async function sweep({ days } = {}) {
        let n = 0;
        try {
            if (closed || typeof store.staleInbound !== 'function') return 0;
            const rows = await (days === undefined ? store.staleInbound() : store.staleInbound(days));
            for (const row of rows || []) {
                try {
                    if (closed || busyUpload(row.upload_id)) continue;
                    if (!(await store.markAbandoned(row.upload_id))) continue;   // moved on since the query: leave it
                    queueDelete(row);
                    n += 1;
                } catch (err) { log('warn', 'sweep: one upload failed', { uploadId: row?.upload_id, error: err?.message }); }
            }
            if (n) log('info', `sweep: ${n} stale upload(s) abandoned`);
        } catch (err) { log('warn', 'sweep failed', { error: err?.message }); }
        return n;
    }
    let sweepTimers = [];
    function startSweeper({ intervalMs = 60 * 60 * 1000, firstMs = 60 * 1000, days } = {}) {
        stopSweeper();
        const run = () => { sweep({ days }).catch(() => {}); };
        sweepTimers = [later(firstMs, run)];
        const iv = setInterval(run, intervalMs);
        iv.unref?.();
        sweepTimers.push(iv);
    }
    function stopSweeper() {
        for (const t of sweepTimers) { clearTimeout(t); clearInterval(t); }
        sweepTimers = [];
    }

    // ---- lifecycle -------------------------------------------------------------------------------------------
    let server = null;
    return {
        app, sweep, startSweeper, stopSweeper,
        listen(port = Number(process.env.VAULT_RELAY_PORT) || RELAY_PORT_DEFAULT) {
            if (!usable) { log('info', 'VAULT_RELAY_TOKEN not set (or shorter than 32): the vault relay stays off'); return null; }
            server = app.listen(port, '127.0.0.1', () => log('info', `listening on 127.0.0.1:${server.address()?.port}`));
            // Requests with "Expect: 100-continue" come here instead of 'request'; the app decides when to say continue.
            server.on('checkContinue', (req, res) => { req.expectsContinue = true; app(req, res); });
            // A chunk may wait 30 s for the receiver and then stream for as long as its bytes keep coming: the relay's
            // own timers (fetch, idle, ack) bound it, never a whole-request limit.
            server.requestTimeout = 0;
            server.on('error', (err) => log('warn', 'could not listen', { error: err?.message }));
            return server;
        },
        close() {
            closed = true;
            stopSweeper();
            for (const job of [...jobs.values()].reverse()) finish(job, job.type === 'delete' ? null : OFFLINE);
            for (const w of waiters.splice(0)) { clearTimeout(w.timer); try { if (!w.res.writableEnded) w.res.status(204).end(); } catch { /* gone */ } }
            try { server?.close(); server?.closeAllConnections?.(); } catch { /* closed */ }
            server = null;
        },
        state() {
            return {
                online: isOnline(), live: liveCache.value, report: { ...report }, queued: queue.length, jobs: jobs.size,
                inflight: [...new Set([...chains.keys(), ...finals.keys()])], chunkJobs: chunkJobs(), waiters: waiters.length,
            };
        },
    };
}

export default { createVaultRelay, byteCount, exactCount, DEFAULT_TIMEOUTS, RELAY_PORT_DEFAULT };
