/*
 * Vault inbound - upload links that let an outsider send the owner a huge file straight to the owner's PC.
 *
 * Nothing large is stored on the server. This module holds the pure rules (quota, link state, tokens) and the DB
 * rows (links and uploads, migration 521). The pure half imports no database: the pool is loaded on first use, so a
 * DB-free test can import it.
 *
 * THE AREA QUOTA
 * --------------
 * The desktop area is capped (VAULT_INBOUND_AREA_BYTES, 500 GiB). What counts against it is what is really in the
 * PC folder (the receiver reports folderBytes; the owner deletes and moves files) PLUS the bytes still to arrive for
 * every open upload (openRemaining), so two senders cannot together overshoot. beginInbound takes a DB lock for the
 * whole check-and-insert so two starts at once cannot both pass.
 */

import crypto from 'crypto';
import { hashPassword, verifyPassword } from './vault-password.js';

const GiB = 1024 * 1024 * 1024;

function intEnv(name, fallback) {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

// A function so the limits are read at call time (a test, or a dotenv load after import, is honoured).
export function inbound() {
    return {
        areaBytes: intEnv('VAULT_INBOUND_AREA_BYTES', 500 * GiB),
        minFreeBytes: intEnv('VAULT_INBOUND_MIN_FREE_BYTES', 50 * GiB),
        defaultLinkBytes: intEnv('VAULT_INBOUND_DEFAULT_LINK_BYTES', 300 * GiB),
        abandonDays: intEnv('VAULT_INBOUND_ABANDON_DAYS', 14)
    };
}
export const INBOUND = inbound();

const MAX_LINK_DAYS = 30;
const AREA_LOCK = 'cf_vault_inbound_area';

const fmt = (n) => {
    const v = Number(n) || 0;
    if (v >= GiB) return `${(v / GiB).toFixed(v >= 10 * GiB ? 0 : 1)} GB`;
    return `${Math.max(0, Math.round(v / (1024 * 1024)))} MB`;
};

// ---------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------

/**
 * Whether a new upload of `size` bytes may start. Checked in this order: no report from the PC, the link's total
 * cap, the area limit, the free-space floor. folderBytes == null means the PC has not reported (offline), so there
 * is nothing to measure against and the start is refused. A missing linkCap means no per-link cap.
 */
export function quotaCheck({ size, folderBytes, freeBytes, openRemaining = 0, linkCap = null, linkUsed = 0 }, cfg = inbound()) {
    // Every number must be a real, finite, non-negative number: NaN makes every comparison false, which would let the
    // start through. The report comes from the PC, so a string or garbage there is refused, never coerced.
    const num = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
    const noReport = (message) => ({ ok: false, code: 'no_report', message });
    if (!num(folderBytes)) {
        return noReport('The receiving PC has not reported in, so the upload cannot start right now. Try again later.');
    }
    if (!num(size) || size <= 0 || !num(openRemaining) || !num(linkUsed) || (linkCap !== null && linkCap !== undefined && !num(linkCap))) {
        return noReport('That upload could not be checked against the limits, so it cannot start. Try again later.');
    }
    if (linkCap !== null && linkCap !== undefined && linkUsed + size > linkCap) {
        return { ok: false, code: 'link_full', message: `This link allows ${fmt(linkCap)} in total and that file would go over it.` };
    }
    if (folderBytes + openRemaining + size > cfg.areaBytes) {
        return { ok: false, code: 'area_full', message: 'The receiving area is full right now. Try again later.' };
    }
    if (!num(freeBytes)) {
        return noReport('The receiving PC has not reported its free space, so the upload cannot start right now. Try again later.');
    }
    if (freeBytes - openRemaining - size < cfg.minFreeBytes) {
        return { ok: false, code: 'disk_low', message: 'The receiving PC does not have enough free disk space for that file.' };
    }
    return { ok: true };
}

/** 'revoked' beats 'expired' beats 'files_used'; otherwise 'active'. */
export function linkState(link, now = new Date()) {
    if (link.revoked_at) return 'revoked';
    if (new Date(link.expires_at) <= new Date(now)) return 'expired';
    if (link.max_files !== null && link.max_files !== undefined && Number(link.files_started) >= Number(link.max_files)) return 'files_used';
    return 'active';
}

export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** 32 random bytes as a 43-char base64url token; only its SHA-256 is stored. */
export function newToken() {
    const token = crypto.randomBytes(32).toString('base64url');
    return { token, tokenHash: hashToken(token) };
}

/** Folder for a link on the PC: sanitised label (max 80) + ' YYYY-MM-DD' of the link's creation (UTC). The PC sanitises again. */
export function folderNameFor(link) {
    let label = String(link.label || '')
        .replace(/[^A-Za-z0-9 ._-]/g, '_')
        .replace(/\s+/g, ' ')
        .slice(0, 80)
        .replace(/^[ .]+|[ .]+$/g, '');
    if (!label) label = 'Upload';
    const d = new Date(link.created_at || Date.now());
    return `${label} ${d.toISOString().slice(0, 10)}`;
}

function safeName(name) {
    const base = String(name || 'file').replace(/[\x00-\x1f\x7f]/g, '').replace(/[\\/]/g, '_').trim();
    return (base || 'file').slice(0, 255);
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

async function pool() {
    return (await import('../utils/db.js')).default;
}

export async function createInboundLink({ createdBy, label, maxBytes, maxFiles, days, password }) {
    const cfg = inbound();
    let cap = Math.floor(Number(maxBytes));
    if (!Number.isFinite(cap) || cap <= 0) cap = cfg.defaultLinkBytes;
    cap = Math.min(cap, cfg.areaBytes);
    const files = maxFiles === null || maxFiles === undefined || maxFiles === '' ? null : Math.max(1, parseInt(maxFiles, 10) || 1);
    const d = Math.min(Math.max(parseInt(days, 10) || 7, 1), MAX_LINK_DAYS);
    const expiresAt = new Date(Date.now() + d * 86400000);
    const { token, tokenHash } = newToken();
    const db = await pool();
    await db.execute(
        `INSERT INTO vault_inbound_links (token_hash, created_by, label, max_bytes, max_files, password_hash, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [tokenHash, createdBy, label ? String(label).slice(0, 120) : null, cap, files,
         password ? await hashPassword(password) : null, expiresAt]);
    const [[link]] = await db.execute('SELECT * FROM vault_inbound_links WHERE token_hash = ?', [tokenHash]);
    // The only moment the token exists in plaintext.
    return { token, link };
}

export async function listInboundLinks() {
    const db = await pool();
    // used_bytes counts against the link's cap the same way beginInbound does (every upload that is not abandoned).
    const [rows] = await db.execute(
        `SELECT l.token_hash, l.created_by, l.label, l.max_bytes, l.max_files, l.expires_at, l.revoked_at, l.files_started,
                l.created_at, l.password_hash IS NOT NULL AS has_password,
                (SELECT COALESCE(SUM(u.size_bytes), 0) FROM vault_inbound_uploads u
                  WHERE u.link_hash = l.token_hash AND u.status <> 'abandoned') AS used_bytes
           FROM vault_inbound_links l ORDER BY l.created_at DESC`);
    return rows;
}

/** One link row by its token hash (the owner's revoke names a link that way), or null. */
export async function getInboundLink(tokenHash) {
    if (typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(tokenHash)) return null;
    const db = await pool();
    const [[link]] = await db.execute('SELECT * FROM vault_inbound_links WHERE token_hash = ?', [tokenHash]);
    return link || null;
}

/** What a link has used against its cap (as beginInbound counts it) and how many of its uploads are still open. */
export async function linkUsage(tokenHash) {
    const db = await pool();
    const [[r]] = await db.execute(
        `SELECT COALESCE(SUM(CASE WHEN status <> 'abandoned' THEN size_bytes ELSE 0 END), 0) AS used,
                COALESCE(SUM(status = 'uploading'), 0) AS open
           FROM vault_inbound_uploads WHERE link_hash = ?`, [tokenHash]);
    return { usedBytes: Number(r.used), openUploads: Number(r.open) };
}

export async function revokeInboundLink(tokenHash) {
    if (typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(tokenHash)) return false;
    const db = await pool();
    const [r] = await db.execute('UPDATE vault_inbound_links SET revoked_at = NOW() WHERE token_hash = ? AND revoked_at IS NULL', [tokenHash]);
    return r.affectedRows > 0;
}

/** The uploads still open on a link (revoking it stops them). */
export async function openUploadsOfLink(tokenHash) {
    if (typeof tokenHash !== 'string' || !/^[0-9a-f]{64}$/.test(tokenHash)) return [];
    const db = await pool();
    const [rows] = await db.execute("SELECT * FROM vault_inbound_uploads WHERE link_hash = ? AND status = 'uploading'", [tokenHash]);
    return rows;
}

/** The link row for a token, or null. The caller applies linkState(); a revoked or expired link is still returned. */
export async function resolveInboundToken(token) {
    if (typeof token !== 'string' || token.length < 16 || token.length > 128) return null;
    const db = await pool();
    const [[link]] = await db.execute('SELECT * FROM vault_inbound_links WHERE token_hash = ?', [hashToken(token)]);
    return link || null;
}

export async function checkInboundPassword(link, password) {
    if (!link.password_hash) return true;
    if (!password) return false;
    return verifyPassword(String(password), link.password_hash);
}

/** Bytes still to arrive for all open uploads. */
export async function openRemainingBytes(conn = null) {
    const db = conn || (await pool());
    const [[r]] = await db.query(
        "SELECT COALESCE(SUM(GREATEST(size_bytes - received_bytes, 0)), 0) AS n FROM vault_inbound_uploads WHERE status = 'uploading'");
    return Number(r.n);
}

const STATE_MESSAGE = {
    revoked: 'This upload link is no longer active.',
    expired: 'This upload link has expired.',
    files_used: 'This link has already been used for all the files it allows.'
};

/**
 * Start an upload on a link. `report` is the PC's last { folderBytes, freeBytes } (null when it has not reported).
 * Returns { uploadId, folder } or { error, status, code }. A DB lock serialises every start (the area limit is shared
 * by all links) and the link row is locked FOR UPDATE, so two concurrent starts cannot both pass.
 */
export async function beginInbound({ link, name, size, report, ipHash = null, db: dbOverride = null }) {
    const bytes = Number(size);
    if (!Number.isInteger(bytes) || bytes <= 0) {
        return { error: 'A file size is required.', status: 400, code: 'bad_size' };
    }
    const db = dbOverride || (await pool());   // dbOverride: tests only
    const conn = await db.getConnection();
    let locked = false;
    try {
        const [[g]] = await conn.query('SELECT GET_LOCK(?, 15) AS ok', [AREA_LOCK]);
        if (Number(g.ok) !== 1) return { error: 'Busy, try again in a moment.', status: 503, code: 'busy' };
        locked = true;
        await conn.beginTransaction();
        try {
            const [[row]] = await conn.query('SELECT * FROM vault_inbound_links WHERE token_hash = ? FOR UPDATE', [link.token_hash]);
            if (!row) { await conn.rollback(); return { error: 'This upload link is no longer active.', status: 404, code: 'gone' }; }
            const state = linkState(row, new Date());
            if (state !== 'active') {
                await conn.rollback();
                return { error: STATE_MESSAGE[state], status: state === 'revoked' ? 404 : 410, code: state };
            }
            const openRemaining = await openRemainingBytes(conn);
            const [[u]] = await conn.query(
                "SELECT COALESCE(SUM(size_bytes), 0) AS n FROM vault_inbound_uploads WHERE link_hash = ? AND status <> 'abandoned'", [row.token_hash]);
            const q = quotaCheck({
                size: bytes,
                folderBytes: report && report.folderBytes !== undefined ? report.folderBytes : null,
                freeBytes: report && report.freeBytes !== undefined ? report.freeBytes : null,
                openRemaining, linkCap: Number(row.max_bytes), linkUsed: Number(u.n)
            });
            if (!q.ok) {
                await conn.rollback();
                const status = q.code === 'link_full' ? 413 : q.code === 'no_report' ? 503 : 507;
                return { error: q.message, status, code: q.code };
            }
            const uploadId = crypto.randomBytes(16).toString('hex');
            const folder = folderNameFor(row);
            await conn.query(
                `INSERT INTO vault_inbound_uploads (upload_id, link_hash, original_name, folder, size_bytes, sender_ip_hash)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [uploadId, row.token_hash, safeName(name), folder, bytes, ipHash]);
            await conn.query('UPDATE vault_inbound_links SET files_started = files_started + 1 WHERE token_hash = ?', [row.token_hash]);
            await conn.commit();
            return { uploadId, folder };
        } catch (e) {
            await conn.rollback().catch(() => {});
            throw e;
        }
    } finally {
        // A connection whose lock could not be released must never go back to the pool: the next user of it would hold
        // the area lock without knowing, and every other start would wait 15 s and fail. Destroying it ends the session,
        // and MySQL drops the lock with it.
        let released = !locked;
        if (locked) {
            try { const [[r]] = await conn.query('SELECT RELEASE_LOCK(?) AS ok', [AREA_LOCK]); released = Number(r?.ok) === 1; } catch { released = false; }
        }
        if (released) conn.release(); else conn.destroy();
    }
}

export async function getInbound(uploadId) {
    if (typeof uploadId !== 'string' || !/^[0-9a-f]{32}$/.test(uploadId)) return null;
    const db = await pool();
    const [[r]] = await db.execute('SELECT * FROM vault_inbound_uploads WHERE upload_id = ?', [uploadId]);
    return r || null;
}

export async function listInbound({ limit = 100 } = {}) {
    const n = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
    const db = await pool();
    const [rows] = await db.query(
        `SELECT u.*, l.label AS link_label
           FROM vault_inbound_uploads u LEFT JOIN vault_inbound_links l ON l.token_hash = u.link_hash
          ORDER BY u.created_at DESC LIMIT ?`, [n]);
    return rows;
}

/** Record the confirmed offset of an open upload (the PC's ack). */
/**
 * Set received_bytes (capped at the size). `from`: only while received_bytes is exactly that (compare-and-set), so a
 * chunk's ack moves it from its own offset to its end and never over a gap or twice (core/vault-relay/relay.js).
 */
export async function setReceived(uploadId, bytes, { from = null } = {}) {
    const b = Math.max(0, Math.floor(Number(bytes)) || 0);
    const db = await pool();
    if (from !== null && from !== undefined) {
        const f = Math.max(0, Math.floor(Number(from)) || 0);
        const [r] = await db.execute(
            "UPDATE vault_inbound_uploads SET received_bytes = LEAST(?, size_bytes) WHERE upload_id = ? AND status = 'uploading' AND received_bytes = ?",
            [b, uploadId, f]);
        return r.affectedRows > 0;
    }
    const [r] = await db.execute(
        "UPDATE vault_inbound_uploads SET received_bytes = LEAST(?, size_bytes) WHERE upload_id = ? AND status = 'uploading'", [b, uploadId]);
    return r.affectedRows > 0;
}

export async function markInboundDone(uploadId, finalName) {
    const db = await pool();
    const [r] = await db.execute(
        "UPDATE vault_inbound_uploads SET status = 'done', received_bytes = size_bytes, final_name = ?, completed_at = NOW() WHERE upload_id = ? AND status = 'uploading'",
        [finalName ? safeName(finalName) : null, uploadId]);
    return r.affectedRows > 0;
}

export async function markAbandoned(uploadId) {
    const db = await pool();
    const [r] = await db.execute("UPDATE vault_inbound_uploads SET status = 'abandoned' WHERE upload_id = ? AND status = 'uploading'", [uploadId]);
    return r.affectedRows > 0;
}

/** Open uploads untouched for `days` days (default VAULT_INBOUND_ABANDON_DAYS). */
export async function staleInbound(days = inbound().abandonDays) {
    const db = await pool();
    const [rows] = await db.execute(
        "SELECT * FROM vault_inbound_uploads WHERE status = 'uploading' AND updated_at < NOW() - INTERVAL ? DAY", [Math.max(1, Math.floor(Number(days)) || 14)]);
    return rows;
}

export default {
    INBOUND, inbound, quotaCheck, linkState, newToken, hashToken, folderNameFor,
    createInboundLink, listInboundLinks, getInboundLink, linkUsage, revokeInboundLink, openUploadsOfLink, resolveInboundToken, checkInboundPassword,
    beginInbound, getInbound, listInbound, setReceived, markInboundDone, markAbandoned, openRemainingBytes, staleInbound
};
