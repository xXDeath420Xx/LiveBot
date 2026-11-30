/*
 * Vault "Send to my PC": upload links that let someone outside CertiFried send the owner a huge file straight to the
 * owner's PC (docs/superpowers/specs/2026-11-29-vault-desktop-tier-design.md). Nothing large is kept on the server: each
 * chunk the sender PATCHes is streamed through to the relay (core/vault-relay/client.js), which hands it to the PC's
 * receiver and answers only once the PC has written it. received_bytes (the PC's ack) is the only authority on position.
 *
 * Mounted at /, after routes/vault.js, NOT under /api: the global apiLimiter is 60 requests a minute and a 250 GB upload
 * is ~16,000 chunk requests. The sender side brings its own per-IP limiters (pages 40/min, API 120/min, chunk PATCHes:
 * 120/min for those that do not get past the link + upload + offset checks, 480/min for those that do (a pipelined
 * sender at ~30 MB/s needs ~110 16 MiB slices a minute), 10 failed
 * password tries per 15 min) and is skipped by the global page limiter and exempt from CSRF in server.js: it has no
 * session, the 256-bit token in the path is the credential, and the only cookie it sets (the password unlock) is
 * SameSite=Strict and path-scoped to that token, so a third-party page cannot ride on it.
 *
 * Owner (requireMemberApi + BOT_OWNER_ID, like the member list):
 *   POST /vault/api/inbound/links                { label, maxGiB, maxFiles, days, password } -> { url, link, note? }  (url shown once)
 *        507 when the cap does not fit the area's free space (last PC report + open uploads); no report -> created with a note
 *   GET  /vault/api/inbound/links                -> { links: [link] }
 *   POST /vault/api/inbound/links/:tokenHash/revoke -> { ok, stopped }   every upload still open on it is stopped too
 *   POST /vault/api/inbound/uploads/:id/stop     -> { ok } | 404 | 409 (not in progress)
 *        Stopping = marked abandoned at once (its remaining bytes stop counting against the area, chunks get 410) and
 *        relayAbandon() queues a delete job for its .part on the PC (a receiver that misses it gets one on its next hello).
 *   GET  /vault/api/inbound/uploads              -> { uploads: [upload], receiver }
 *        upload.state: uploading | paused_offline | paused_live | done | abandoned (paused from relayStatus())
 *        receiver: { state: online|offline|live, online, live, folderBytes, freeBytes, reportedAt, areaBytes }
 *
 * Sender (no session; a password link needs the unlock cookie on every call, else 401 { code: 'locked' }):
 *   GET   /vault/in/:token                       the upload page (views/vault-in.ejs), the unlock form, or a plain
 *                                                "not found" (404) / "expired" / "used" (410) page
 *   POST  /vault/in/:token/unlock                form { password } -> 303 back to the page with the cookie | 401 form
 *   GET   /vault/in/:token/api/status            -> { receiver: online|offline, linkRemainingBytes, linkState }
 *         A sender is never told the owner is live (privacy ruling): live reads "offline" on every sender answer.
 *   POST  /vault/in/:token/api/uploads           { name, size } -> { uploadId, chunkBytes } | 4xx/503 { error, code }
 *   GET   /vault/in/:token/api/uploads/:id       -> { uploadId, name, size, offset, done, chunkBytes } (this link's only)
 *   PATCH /vault/in/:token/api/uploads/:id       raw body (application/octet-stream), X-Upload-Offset, X-Chunk-Sha256?
 *                                                X-Upload-Offset may be ahead of the confirmed offset (a few slices
 *                                                in flight); the relay answers each in offset order
 *                                                -> 200 { offset } | 409 { offset } | 503 { paused: offline|busy, retryAfter }
 *                                                | 400/404/410/411/413/415 { error, code }
 *   POST  /vault/in/:token/api/uploads/:id/complete -> 200 { done: true } | 409 { offset } | 503 { paused, retryAfter }
 *
 * Link state: unknown or revoked -> 404 everywhere. Expired, or every allowed file started -> no new upload (410), but
 * an upload already started may keep sending chunks and finish (owner's call: a 250 GB transfer started on the last day
 * is not thrown away), and the page then offers resuming only.
 */
import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';   // dashboard/node_modules: 7.x (no ipKeyGenerator export; that is 8.x)
import logger from '../../utils/logger.js';
import vault from '../../core/vault-manager.js';
import inboundStore, { inbound, linkState } from '../../core/vault-inbound.js';
import relayClient from '../../core/vault-relay/client.js';
import { requireMemberApi, ownerOnly, clientIp, auditCtx } from './vault.js';

const GiB = 1024 ** 3;
const MAX_RELAY_CHUNK = 64 * 1024 * 1024;   // the relay refuses more (core/vault-relay/relay.js)
// A pipelined sender (vault-in-core.js) has a few slices in flight, so a slice may start ahead of received_bytes. The
// relay keeps each upload's chain in order and decides exactly (MAX_UPLOAD_CHUNKS there); this only keeps a wild offset
// from reaching it.
const MAX_AHEAD_BYTES = 8 * MAX_RELAY_CHUNK;   // = MAX_UPLOAD_CHUNKS x the relay's largest chunk
const MAX_LINK_DAYS = 30;
const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ID_RE = /^[0-9a-f]{32}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const SHA_RE = /^[0-9a-f]{64}$/i;
const DIGITS = /^\d{1,16}$/;
const UNLOCK_RE = /^(\d{10,16})\.([A-Za-z0-9_-]{43})$/;
const COOKIE = 'cf_vault_in';
// How long the sender's client should wait before trying again. Offline: the page polls the cheap status call meanwhile.
// (Owner live is answered as offline: senders are not told the owner is streaming.)
const RETRY_AFTER = Object.freeze({ offline: 15, busy: 5 });
// The sender page's state line, verbatim from the spec. The client script (public/js/vault-in.js) shows these.
export const SENDER_COPY = Object.freeze({
    uploading: 'Uploading',
    paused_offline: "Paused: the recipient's computer is offline (it will continue by itself)",
    paused_retry: 'Paused: retrying',
    done: 'Done',
});
const STATE_TEXT = {
    expired: 'This upload link has expired. An upload you already started can still finish.',
    files_used: 'This link has already been used for all the files it allows.',
};
// Without SESSION_SECRET (never in production: the session store needs it too) unlocks only last for this process.
const FALLBACK_SECRET = crypto.randomBytes(32).toString('hex');

const val = (v) => (typeof v === 'function' ? v() : v);
const iso = (d) => (d ? new Date(d).toISOString() : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
const labelOf = (link) => (link && link.label) || 'Unlabelled';
const requireInboundOwner = ownerOnly('Only the vault owner can manage upload links.');

/** The receiver as the owner sees it. A failed relayStatus() is offline. */
function receiverState(st) {
    if (!st || st.status !== 200) return 'offline';
    if (st.live) return 'live';
    return st.online ? 'online' : 'offline';
}
/** ... and as a sender sees it: never 'live' (privacy ruling: senders are not told the owner is streaming). */
const senderReceiverState = (st) => (receiverState(st) === 'online' ? 'online' : 'offline');

/** Locals for views/vault-in.ejs. Exported so the render test uses exactly what the route passes. */
export function senderLocals({ token = '', link = null, state, mode = null, remainingBytes = 0, chunkBytes = 0, error = null }) {
    const base = token ? `/vault/in/${token}` : '';
    const maxFiles = link && link.max_files !== null && link.max_files !== undefined ? Number(link.max_files) : null;
    const remaining = Math.max(0, Number(remainingBytes) || 0);
    return {
        state,
        error,
        unlockUrl: base ? `${base}/unlock` : '',
        link: link ? {
            label: link.label || null,
            maxFiles,
            mode,
            maxBytes: Number(link.max_bytes) || 0,
            maxBytesLabel: vault.formatBytes(link.max_bytes),
            remainingBytes: remaining,
            remainingLabel: vault.formatBytes(remaining),
            expiresAt: iso(link.expires_at),
            hasPassword: !!link.password_hash,
        } : null,
        // What the client script reads (#vin-config). Nothing secret: the token is already in the address bar.
        config: link && state === 'ok' ? {
            api: `${base}/api`,
            linkKey: String(link.token_hash || '').slice(0, 16),
            mode,
            maxFiles,
            maxBytes: Number(link.max_bytes) || 0,
            remainingBytes: remaining,
            chunkBytes: Number(chunkBytes) || 0,
            copy: SENDER_COPY,
        } : null,
    };
}

/** A link as the owner's section shows it. Never carries the password hash. */
function publicLink(row, now) {
    return {
        tokenHash: row.token_hash,
        label: row.label || null,
        maxBytes: Number(row.max_bytes) || 0,
        maxFiles: row.max_files === null || row.max_files === undefined ? null : Number(row.max_files),
        filesStarted: Number(row.files_started) || 0,
        usedBytes: Number(row.used_bytes) || 0,
        hasPassword: row.has_password !== undefined ? !!Number(row.has_password) : !!row.password_hash,
        expiresAt: iso(row.expires_at),
        revokedAt: iso(row.revoked_at),
        createdAt: iso(row.created_at),
        state: linkState(row, new Date(now)),
    };
}

function cookieValues(req, name) {
    const out = [];
    for (const part of String(req.headers.cookie || '').split(';')) {
        const i = part.indexOf('=');
        if (i > 0 && part.slice(0, i).trim() === name) out.push(part.slice(i + 1).trim());
    }
    return out;
}

/**
 * Build the router. Everything it talks to is injectable for the DB-free tests:
 *   store   core/vault-inbound.js (resolveInboundToken, checkInboundPassword, linkUsage, openRemainingBytes, beginInbound, getInbound,
 *           createInboundLink, listInboundLinks, getInboundLink, revokeInboundLink, openUploadsOfLink, markAbandoned, listInbound)
 *   relay   core/vault-relay/client.js (relayStatus, relayChunk, relayFinalize, relayAbandon)
 *   audit   vault.audit
 *   secret  HMAC key for the unlock cookie and the stored sender-IP hash (default SESSION_SECRET)
 */
export function createVaultInboundRouter({
    store = inboundStore,
    relay = relayClient,
    audit = (entry) => vault.audit(entry),
    secret = () => process.env.SESSION_SECRET || FALLBACK_SECRET,
    chunkBytes = () => vault.CONFIG.chunkBytes,
    limits = {},
    now = () => Date.now(),
    drainIdleMs = 60_000,
} = {}) {
    const router = express.Router();
    const lim = { page: 40, api: 120, chunk: 480, unlock: 10, ...limits };
    const key = () => String(val(secret));
    const chunk = () => Number(val(chunkBytes)) || 16 * 1024 * 1024;
    const unlockMs = () => inbound().abandonDays * 86400000;   // as long as an untouched upload is kept
    // Keyed like routes/vault.js's shareLimiter / unlockLimiter: clientIp() (CF-Connecting-IP, then X-Forwarded-For,
    // then req.ip).
    const ipKey = clientIp;
    const ipHash = (ip) => crypto.createHmac('sha256', key()).update(`vault-in-ip:${ip || ''}`).digest('hex');
    const safeAudit = async (entry) => {
        try { await audit(entry); } catch (err) { logger.warn(`[VaultInbound] audit failed: ${err.message}`); }
    };

    // ---- answers ------------------------------------------------------------------------------------------
    /*
     * Every JSON answer goes through here. A chunk PATCH answered before its body was all read (a check failed, or the
     * relay answered early) must not be answered while the sender is still writing: nginx does not buffer the body
     * (proxy_request_buffering off) and cf-edge pipes it, so the sender is still on the wire, and closing a socket with
     * unread data resets it; the browser then loses the answer and sees only a network error. So, like the relay's own
     * answer(): read the rest away (nothing of it is kept), then answer, with Connection: close. Bounded: only a body
     * whose Content-Length is at most the largest chunk is drained, and the drain ends when no byte has come for
     * drainIdleMs (a slow sender that keeps sending is drained to the end); the sender, quiet by then, is answered and
     * the request dropped. A body with no usable length, or a larger one, is never read: answered at once and dropped.
     */
    function answer(req, res, status, body, retryAfter = null) {
        if (res.headersSent || res.writableEnded || res.locals.vinAnswering) return;
        if (retryAfter) res.set('Retry-After', String(retryAfter));
        const send = () => { if (!res.headersSent && !res.writableEnded && !res.destroyed) res.status(status).json(body); };
        if (req.complete || req.readableEnded) return send();
        res.locals.vinAnswering = true;
        res.set('Connection', 'close');
        const dropAfter = () => res.once('finish', () => { try { req.destroy(); } catch { /* gone */ } });
        const lenH = req.headers['content-length'];
        const declared = typeof lenH === 'string' && DIGITS.test(lenH) ? Number(lenH) : null;
        if (declared === null || declared > MAX_RELAY_CHUNK || req.headers['transfer-encoding'] || req.destroyed) {
            dropAfter();
            return send();
        }
        let stop = null;
        const idle = () => {
            clearTimeout(stop);
            stop = setTimeout(() => { req.off('data', idle); dropAfter(); send(); }, drainIdleMs);
            stop.unref?.();
        };
        idle();
        req.on('data', idle);
        req.once('end', () => { clearTimeout(stop); send(); });
        req.once('error', () => clearTimeout(stop));
        req.once('close', () => { if (!req.readableEnded) clearTimeout(stop); });
        req.resume();
        return undefined;
    }
    const paused = (req, res, reason) => {
        const r = RETRY_AFTER[reason] ? reason : 'offline';
        answer(req, res, 503, { paused: r, retryAfter: RETRY_AFTER[r] }, RETRY_AFTER[r]);
    };
    const wrap = (fn) => async (req, res, next) => {
        try { await fn(req, res, next); } catch (err) {
            logger.error(`[VaultInbound] ${req.method} ${req.path.replace(/\/vault\/in\/[^/]+/, '/vault/in/:token')} failed: ${err.message}`);
            answer(req, res, 500, { error: 'Something went wrong. Try again in a moment.', code: 'server_error' });
        }
    };

    // ---- password unlock -----------------------------------------------------------------------------------
    // "<expiry ms>.<HMAC(link, its password hash, expiry)>": bound to one link, cannot be edited or extended.
    const unlockSig = (link, exp) => crypto.createHmac('sha256', key())
        .update(`vault-in-unlock:v1:${link.token_hash}:${link.password_hash || ''}:${exp}`).digest('base64url');
    function isUnlocked(req, link) {
        if (!link.password_hash) return true;
        for (const v of cookieValues(req, COOKIE)) {
            const m = v.match(UNLOCK_RE);
            if (!m || Number(m[1]) <= now()) continue;
            const want = Buffer.from(unlockSig(link, m[1]));
            const got = Buffer.from(m[2]);
            if (got.length === want.length && crypto.timingSafeEqual(got, want)) return true;
        }
        return false;
    }
    function setUnlockCookie(req, res, token, link) {
        const ms = unlockMs();
        const exp = now() + ms;
        res.cookie(COOKIE, `${exp}.${unlockSig(link, exp)}`, {
            path: `/vault/in/${token}`, httpOnly: true, sameSite: 'strict', maxAge: ms,
            secure: req.secure || process.env.NODE_ENV === 'production', encode: String,
        });
    }

    // ---- limiters ------------------------------------------------------------------------------------------
    const pageLimiter = rateLimit({
        windowMs: 60 * 1000, limit: lim.page, standardHeaders: true, legacyHeaders: false, keyGenerator: ipKey,
        message: 'Too many requests. Wait a minute.',
    });
    // Only failed tries count (a right password answers 303), like the share links' unlock.
    const unlockLimiter = rateLimit({
        windowMs: 15 * 60 * 1000, limit: lim.unlock, standardHeaders: true, legacyHeaders: false, keyGenerator: ipKey,
        skipSuccessfulRequests: true, message: 'Too many attempts. Wait a few minutes.',
    });
    const apiLimiter = rateLimit({
        windowMs: 60 * 1000, limit: lim.api, standardHeaders: true, legacyHeaders: false, keyGenerator: ipKey,
        handler: (req, res, next, options) => answer(req, res, options.statusCode, { error: 'Too many requests. Wait a minute.', code: 'rate_limited' }),
    });

    // ---- sender: shared steps ------------------------------------------------------------------------------
    async function withLink(req, res, next) {
        res.set('Cache-Control', 'no-store');
        res.set('X-Robots-Tag', 'noindex, nofollow');
        try {
            const token = req.params.token;
            const link = TOKEN_RE.test(token) ? await store.resolveInboundToken(token) : null;
            if (!link || link.revoked_at) {
                return answer(req, res, 404, { error: 'This upload link does not exist or is no longer active.', code: 'not_found' });
            }
            req.inLink = link;
            req.inState = linkState(link, new Date(now()));
            return next();
        } catch (err) {
            logger.error(`[VaultInbound] link lookup failed: ${err.message}`);
            return answer(req, res, 500, { error: 'Something went wrong. Try again in a moment.', code: 'server_error' });
        }
    }
    function requireUnlocked(req, res, next) {
        if (isUnlocked(req, req.inLink)) return next();
        return answer(req, res, 401, { error: 'This link needs its password. Reload the page and enter it.', code: 'locked' });
    }
    // Chunk PATCHes. 120 a minute for everything was ~32 MB/s at 16 MiB slices, the ceiling of a fast pipelined sender.
    // So: every PATCH first passes chunkGuard (lim.api a minute, its own counter), which runs before anything is looked
    // up, but a PATCH that gets past the link, upload and offset checks is taken off it again (req.vinChunkValid): bogus
    // tokens, other links' uploads and wild offsets stay at 120/min. Only a valid one then counts on chunkLimiter
    // (480/min, ~128 MB/s), applied inside the route once it is validated.
    const chunkGuard = rateLimit({
        windowMs: 60 * 1000, limit: lim.api, standardHeaders: true, legacyHeaders: false, keyGenerator: ipKey,
        skipSuccessfulRequests: true, requestWasSuccessful: (req) => req.vinChunkValid === true,
        handler: (req, res, next, options) => answer(req, res, options.statusCode, { error: 'Too many requests. Wait a minute.', code: 'rate_limited' }),
    });
    const chunkLimiter = rateLimit({
        windowMs: 60 * 1000, limit: lim.chunk, standardHeaders: true, legacyHeaders: false, keyGenerator: ipKey,
        handler: (req, res, next, options) => {
            answer(req, res, options.statusCode, { error: 'Too many requests. Wait a minute.', code: 'rate_limited' });
            req.vinLimited?.(true);
        },
    });
    /** Count a validated chunk on chunkLimiter: true when it was over the limit (already answered 429). */
    const chunkLimited = (req, res) => new Promise((resolve) => {
        req.vinLimited = resolve;
        Promise.resolve(chunkLimiter(req, res, () => resolve(false))).catch(() => resolve(false));
    });
    const sender = [apiLimiter, withLink, requireUnlocked];
    const senderChunk = [chunkGuard, withLink, requireUnlocked];

    /** This link's upload, or an answer (404 for another link's or an unknown id, 410 when abandoned). */
    async function uploadOf(req, res) {
        const id = req.params.id;
        const row = ID_RE.test(String(id)) ? await store.getInbound(id) : null;
        if (!row || row.link_hash !== req.inLink.token_hash) {
            answer(req, res, 404, { error: 'That upload was not found.', code: 'unknown_upload' });
            return null;
        }
        if (row.status === 'abandoned') {
            answer(req, res, 410, { error: 'This upload was stopped. Pick the file again to start over.', code: 'abandoned' });
            return null;
        }
        return row;
    }

    /** Which page a link gets: new uploads, resume-only (expired or all files started, one still open), or gone. */
    async function pageView(link) {
        const st = linkState(link, new Date(now()));
        const usage = await store.linkUsage(link.token_hash);
        if (st === 'active') return { mode: 'new', remainingBytes: Math.max(0, Number(link.max_bytes) - usage.usedBytes) };
        if (usage.openUploads > 0) return { mode: 'resume', remainingBytes: 0 };
        return { gone: st === 'expired' ? 'expired' : 'used' };
    }

    function renderSender(res, status, args) {
        res.set('X-Robots-Tag', 'noindex, nofollow');
        res.set('Cache-Control', 'private, no-store');
        res.set('Referrer-Policy', 'no-referrer');
        return res.status(status).render('vault-in', senderLocals({ chunkBytes: chunk(), ...args }));
    }

    // ---- sender: page and unlock ---------------------------------------------------------------------------
    router.get('/vault/in/:token', pageLimiter, async (req, res) => {
        try {
            const token = req.params.token;
            const link = TOKEN_RE.test(token) ? await store.resolveInboundToken(token) : null;
            if (!link || link.revoked_at) return renderSender(res, 404, { state: 'notfound' });
            const view = await pageView(link);
            if (view.gone) return renderSender(res, 410, { state: view.gone });
            if (!isUnlocked(req, link)) return renderSender(res, 200, { token, link, state: 'locked' });
            if (link.password_hash) setUnlockCookie(req, res, token, link);   // rolling, while the sender keeps coming back
            return renderSender(res, 200, { token, link, state: 'ok', mode: view.mode, remainingBytes: view.remainingBytes });
        } catch (err) {
            logger.error(`[VaultInbound] sender page failed: ${err.message}`);
            return res.status(500).send('Error.');
        }
    });

    router.post('/vault/in/:token/unlock', unlockLimiter, async (req, res) => {
        try {
            const token = req.params.token;
            const link = TOKEN_RE.test(token) ? await store.resolveInboundToken(token) : null;
            if (!link || link.revoked_at) return renderSender(res, 404, { state: 'notfound' });
            const view = await pageView(link);
            if (view.gone) return renderSender(res, 410, { state: view.gone });
            if (!link.password_hash) return res.redirect(303, `/vault/in/${token}`);
            const pw = req.body?.password;
            const ok = typeof pw === 'string' && pw.length > 0 && pw.length <= 1024 && await store.checkInboundPassword(link, pw);
            if (!ok) {
                await safeAudit({ actorId: null, action: 'inbound_password_fail', detail: `upload link "${labelOf(link)}"`, ...auditCtx(req) });
                return renderSender(res, 401, { token, link, state: 'locked', error: 'Wrong password.' });
            }
            setUnlockCookie(req, res, token, link);
            return res.redirect(303, `/vault/in/${token}`);
        } catch (err) {
            logger.error(`[VaultInbound] unlock failed: ${err.message}`);
            return res.status(500).send('Error.');
        }
    });

    // ---- sender: API ---------------------------------------------------------------------------------------
    router.get('/vault/in/:token/api/status', ...sender, wrap(async (req, res) => {
        const [st, usage] = await Promise.all([relay.relayStatus(), store.linkUsage(req.inLink.token_hash)]);
        res.json({
            receiver: senderReceiverState(st),
            linkRemainingBytes: req.inState === 'active' ? Math.max(0, Number(req.inLink.max_bytes) - usage.usedBytes) : 0,
            linkState: req.inState,
        });
    }));

    router.post('/vault/in/:token/api/uploads', ...sender, wrap(async (req, res) => {
        const link = req.inLink;
        if (req.inState !== 'active') return answer(req, res, 410, { error: STATE_TEXT[req.inState] || STATE_TEXT.expired, code: req.inState });
        const { name, size } = req.body || {};
        if (typeof name !== 'string' || !name.trim() || name.length > 1024) {
            return answer(req, res, 400, { error: 'A file name is required.', code: 'bad_name' });
        }
        if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) {
            return answer(req, res, 400, { error: 'A file size is required.', code: 'bad_size' });
        }
        // The PC's report only from a successful status: a failed one has none, and the start is then refused plainly.
        const st = await relay.relayStatus();
        const report = st && st.status === 200 ? { folderBytes: st.folderBytes ?? null, freeBytes: st.freeBytes ?? null } : null;
        const out = await store.beginInbound({ link, name, size, report, ipHash: ipHash(clientIp(req)) });
        if (out.error) return answer(req, res, out.status || 400, { error: out.error, code: out.code || 'refused' });
        await safeAudit({
            actorId: null, action: 'inbound_start',
            detail: `${vault.cleanName(name)} (${vault.formatBytes(size)}) via upload link "${labelOf(link)}"`, ...auditCtx(req),
        });
        return res.json({ uploadId: out.uploadId, chunkBytes: chunk() });
    }));

    router.get('/vault/in/:token/api/uploads/:id', ...sender, wrap(async (req, res) => {
        const row = await uploadOf(req, res);
        if (!row) return;
        res.json({
            uploadId: row.upload_id, name: row.original_name, size: Number(row.size_bytes),
            offset: Number(row.received_bytes), done: row.status === 'done', chunkBytes: chunk(),
        });
    }));

    /*
     * The chunk. `req` arrives unread (the global body parsers leave application/octet-stream alone) and is piped
     * straight into the relay by relayChunk: nothing buffers the chunk, nothing writes it to disk here.
     */
    router.patch('/vault/in/:token/api/uploads/:id', ...senderChunk, wrap(async (req, res) => {
        const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (type !== 'application/octet-stream') {
            return answer(req, res, 415, { error: 'Send the piece as application/octet-stream.', code: 'bad_type' });
        }
        const offH = req.headers['x-upload-offset'];
        const offset = typeof offH === 'string' && DIGITS.test(offH) && Number.isSafeInteger(Number(offH)) ? Number(offH) : null;
        if (offset === null) return answer(req, res, 400, { error: 'X-Upload-Offset header required.', code: 'bad_offset' });
        const shaH = req.headers['x-chunk-sha256'];
        if (shaH !== undefined && shaH !== '' && !(typeof shaH === 'string' && SHA_RE.test(shaH))) {
            return answer(req, res, 400, { error: 'X-Chunk-Sha256 must be 64 hex characters.', code: 'bad_sha256' });
        }
        const lenH = req.headers['content-length'];
        const length = typeof lenH === 'string' && DIGITS.test(lenH) ? Number(lenH) : null;
        if (length === null || req.headers['transfer-encoding']) {
            return answer(req, res, 411, { error: 'Content-Length is required.', code: 'length_required' });
        }
        if (length === 0) return answer(req, res, 400, { error: 'The piece is empty.', code: 'empty' });
        if (length > Math.min(MAX_RELAY_CHUNK, chunk() * 4)) {
            return answer(req, res, 413, { error: 'That piece is too large.', code: 'too_large' });
        }

        const row = await uploadOf(req, res);
        if (!row) return;
        const got = Number(row.received_bytes) || 0;
        const size = Number(row.size_bytes);
        if (row.status === 'done') return answer(req, res, 409, { offset: size });
        if (offset < got || offset - got > MAX_AHEAD_BYTES) return answer(req, res, 409, { offset: got });
        if (offset + length > size) return answer(req, res, 400, { error: 'That piece goes past the end of the file.', code: 'past_end' });
        req.vinChunkValid = true;   // off chunkGuard's count (see the limiters), onto chunkLimiter's
        if (await chunkLimited(req, res)) return;

        const r = await relay.relayChunk(row.upload_id, { offset, sha256: shaH ? shaH.toLowerCase() : null, length, stream: req });
        switch (r?.status) {
            case 200:
                if (Number.isSafeInteger(r.offset)) return answer(req, res, 200, { offset: r.offset });
                return paused(req, res, 'busy');
            case 409: {
                let at = Number.isSafeInteger(r.offset) ? r.offset : null;
                if (at === null) at = Number((await store.getInbound(row.upload_id))?.received_bytes) || 0;
                return answer(req, res, 409, { offset: at });
            }
            case 503: return paused(req, res, r.reason);
            // The PC could not write it and nothing advanced: "retrying". The sender client re-reads the offset
            // (GET .../uploads/:id) after any 5xx before it sends again, and a 409 corrects it if it is still off.
            case 502: return paused(req, res, 'busy');
            case 404: return answer(req, res, 404, { error: 'This upload is no longer open.', code: 'unknown_upload' });
            case 411: return answer(req, res, 411, { error: 'Content-Length is required.', code: 'length_required' });
            case 413: return answer(req, res, 413, { error: 'That piece is too large.', code: 'too_large' });
            case 400: return answer(req, res, 400, { error: 'That piece was not accepted.', code: typeof r.reason === 'string' ? r.reason : 'bad_request' });
            // 401 (token mismatch), 500 or anything else the relay never normally says: a fault on our side, not the PC
            // being off. "Retrying", and client.js has logged it for the owner.
            default: return paused(req, res, 'busy');
        }
    }));

    router.post('/vault/in/:token/api/uploads/:id/complete', ...sender, wrap(async (req, res) => {
        const row = await uploadOf(req, res);
        if (!row) return;
        if (row.status === 'done') return answer(req, res, 200, { done: true });
        const got = Number(row.received_bytes) || 0;
        if (got !== Number(row.size_bytes)) return answer(req, res, 409, { offset: got });
        const r = await relay.relayFinalize(row.upload_id);
        switch (r?.status) {
            case 200: {
                // Audited here only when this call finished it (recorded); a done reached by a late ack was audited by
                // the relay (core/vault-relay/index.js). One inbound_done row per upload.
                if (r.recorded !== true) return answer(req, res, 200, { done: true });
                const name = typeof r.finalName === 'string' && r.finalName ? r.finalName : row.original_name;
                await safeAudit({
                    actorId: null, action: 'inbound_done', bytes: Number(row.size_bytes), completed: true,
                    detail: `${vault.cleanName(name)} (${vault.formatBytes(row.size_bytes)}) via upload link "${labelOf(req.inLink)}"`,
                    ...auditCtx(req),
                });
                return answer(req, res, 200, { done: true });
            }
            case 409: return answer(req, res, 409, { offset: Number.isSafeInteger(r.offset) ? r.offset : got });
            case 404: return answer(req, res, 404, { error: 'This upload is no longer open.', code: 'unknown_upload' });
            case 503: return paused(req, res, r.reason);
            case 502: return paused(req, res, 'busy');
            default: return paused(req, res, 'busy');   // 401, 500, ...: see the chunk route
        }
    }));

    // ---- owner ---------------------------------------------------------------------------------------------
    const owner = [requireMemberApi, requireInboundOwner];
    const ownerWrap = (what, fn) => async (req, res) => {
        try { await fn(req, res); } catch (err) {
            logger.error(`[VaultInbound] ${what} failed: ${err.message}`);
            if (!res.headersSent) res.status(500).json({ error: `Could not ${what}.` });
        }
    };

    router.post('/vault/api/inbound/links', ...owner, ownerWrap('create the link', async (req, res) => {
        const b = req.body || {};
        const blank = (v) => v === undefined || v === null || v === '';
        const bad = (error) => res.status(400).json({ error });
        if (!blank(b.label) && typeof b.label !== 'string') return bad('The label must be text.');
        const label = typeof b.label === 'string' ? b.label.trim().slice(0, 120) || null : null;

        const area = inbound().areaBytes;
        let maxBytes = null;
        if (!blank(b.maxGiB)) {
            const g = typeof b.maxGiB === 'number' || typeof b.maxGiB === 'string' ? Number(b.maxGiB) : NaN;
            if (!Number.isFinite(g) || g <= 0) return bad('The size limit must be a number of GB.');
            maxBytes = Math.floor(g * GiB);
            if (maxBytes > area) return bad(`A link can allow at most ${vault.formatBytes(area)}, the size of the receiving area.`);
        }
        let maxFiles = null;
        if (!blank(b.maxFiles)) {
            const n = Number(b.maxFiles);
            if (!Number.isInteger(n) || n < 1 || n > 10000) return bad('The file limit must be a whole number, 1 or more.');
            maxFiles = n;
        }
        let days = 7;
        if (!blank(b.days)) {
            const n = Number(b.days);
            if (!Number.isInteger(n) || n < 1 || n > MAX_LINK_DAYS) return bad(`A link lasts 1 to ${MAX_LINK_DAYS} days.`);
            days = n;
        }
        let password = null;
        if (!blank(b.password)) {
            if (typeof b.password !== 'string' || b.password.length > 200) return bad('The password must be text, at most 200 characters.');
            password = b.password;
        }

        // Spec §5: a link whose cap would not fit the area is refused, measured against the PC's last report (folder
        // size) plus what open uploads still have to send. No report (never reported, or the relay is down): allowed,
        // and the owner is told the space is checked when an upload starts (beginInbound does that, under its lock).
        const cfg = inbound();
        const cap = maxBytes ?? Math.min(cfg.defaultLinkBytes, cfg.areaBytes);
        const st = await relay.relayStatus();
        const folderBytes = st && st.status === 200 ? num(st.folderBytes) : null;
        let note = null;
        if (folderBytes === null) {
            note = 'The PC has not reported how full the receiving area is, so the space is checked when an upload starts.';
        } else {
            const left = Math.max(0, cfg.areaBytes - folderBytes - (Number(await store.openRemainingBytes()) || 0));
            if (cap > left) {
                return res.status(507).json({
                    error: `Only ${vault.formatBytes(left)} of the receiving area is free right now, so a ${vault.formatBytes(cap)} link would not fit. Make the limit smaller or clear space on the PC.`,
                });
            }
        }

        const out = await store.createInboundLink({ createdBy: req.user.id, label, maxBytes, maxFiles, days, password });
        const link = publicLink(out.link, now());
        const bits = [`up to ${vault.formatBytes(link.maxBytes)}`, `${days} day${days === 1 ? '' : 's'}`,
            maxFiles === 1 ? 'one file' : maxFiles ? `${maxFiles} files` : 'any number of files'];
        if (password) bits.push('password');
        await safeAudit({ actorId: req.user.id, action: 'inbound_link_create', detail: `upload link "${labelOf(link)}" (${bits.join(', ')})`, ...auditCtx(req) });
        const base = (process.env.DASHBOARD_URL || '').replace(/\/+$/, '');
        res.json(note ? { url: `${base}/vault/in/${out.token}`, link, note } : { url: `${base}/vault/in/${out.token}`, link });
    }));

    router.get('/vault/api/inbound/links', ...owner, ownerWrap('load the links', async (req, res) => {
        const t = now();
        res.json({ links: (await store.listInboundLinks()).map((r) => publicLink(r, t)) });
    }));

    /*
     * Stop one open upload: abandoned in the DB first (so it stops counting against the area at once and its chunks get
     * 410 even if the relay is down), then the relay drops any chunk in flight and queues a delete job for the .part.
     * If the relay cannot be reached, the receiver's next hello reports the .part and the relay queues the delete then.
     */
    async function stopUpload(req, row, why, link = null) {
        if (!(await store.markAbandoned(row.upload_id))) return false;
        const r = await relay.relayAbandon(row.upload_id).catch(() => null);
        if (r?.status !== 202) logger.warn(`[VaultInbound] stop: the relay did not queue the delete (${r?.status ?? 'no answer'}); the receiver's next hello will`);
        await safeAudit({
            actorId: req.user.id, action: 'inbound_stop', bytes: Number(row.received_bytes) || 0, completed: false,
            detail: `${vault.cleanName(row.original_name)} (${vault.formatBytes(row.received_bytes)} of ${vault.formatBytes(row.size_bytes)}) via upload link "${labelOf(link)}", ${why}`,
            ...auditCtx(req),
        });
        return true;
    }

    router.post('/vault/api/inbound/links/:tokenHash/revoke', ...owner, ownerWrap('revoke the link', async (req, res) => {
        const h = req.params.tokenHash;
        if (!HASH_RE.test(h)) return res.status(400).json({ error: 'Bad link id.' });
        const link = await store.getInboundLink(h);
        const ok = await store.revokeInboundLink(h);
        if (ok) await safeAudit({ actorId: req.user.id, action: 'inbound_link_revoke', detail: `upload link "${labelOf(link)}"`, ...auditCtx(req) });
        // The confirm promises "an upload still in progress on it stops too": stop them now, not at the 14-day sweep.
        // (Also on a repeat revoke, so a link revoked before this existed gets its uploads stopped.)
        let stopped = 0;
        if (link) {
            for (const row of await store.openUploadsOfLink(h)) {
                if (await stopUpload(req, row, 'stopped because the link was revoked', link)) stopped++;
            }
        }
        return res.json({ ok, stopped });
    }));

    router.post('/vault/api/inbound/uploads/:id/stop', ...owner, ownerWrap('stop the upload', async (req, res) => {
        const id = req.params.id;
        if (!ID_RE.test(id)) return res.status(400).json({ error: 'Bad upload id.' });
        const row = await store.getInbound(id);
        if (!row) return res.status(404).json({ error: 'That upload was not found.' });
        if (row.status !== 'uploading') return res.status(409).json({ error: 'That upload is not in progress.' });
        const link = await store.getInboundLink(row.link_hash);
        if (!(await stopUpload(req, row, 'stopped by the owner', link))) return res.status(409).json({ error: 'That upload is not in progress.' });
        return res.json({ ok: true });
    }));

    router.get('/vault/api/inbound/uploads', ...owner, ownerWrap('load the received files', async (req, res) => {
        const [rows, st] = await Promise.all([store.listInbound({ limit: req.query.limit }), relay.relayStatus()]);
        const ok = !!st && st.status === 200;
        const receiver = {
            state: receiverState(st),
            online: ok && !!st.online,
            live: ok && !!st.live,
            folderBytes: ok ? num(st.folderBytes) : null,
            freeBytes: ok ? num(st.freeBytes) : null,
            reportedAt: ok && typeof st.reportedAt === 'string' ? st.reportedAt : null,
            areaBytes: inbound().areaBytes,
        };
        const stateOf = (u) => {
            if (u.status !== 'uploading') return u.status;
            if (receiver.live) return 'paused_live';
            return receiver.online ? 'uploading' : 'paused_offline';
        };
        res.json({
            receiver,
            uploads: rows.map((u) => ({
                uploadId: u.upload_id,
                name: u.original_name,
                finalName: u.final_name || null,
                folder: u.folder,
                size: Number(u.size_bytes) || 0,
                received: Number(u.received_bytes) || 0,
                linkLabel: u.link_label ?? null,
                state: stateOf(u),
                createdAt: iso(u.created_at),
                updatedAt: iso(u.updated_at),
                completedAt: iso(u.completed_at),
            })),
        });
    }));

    return router;
}

export default createVaultInboundRouter();
