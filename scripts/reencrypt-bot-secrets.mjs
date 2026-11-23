#!/usr/bin/env node
/**
 * Re-encrypt every BOT_ENCRYPTION_KEY value in the database with the current key.
 *
 * Used for a BOT_ENCRYPTION_KEY rotation: with BOT_ENCRYPTION_KEY = new key and
 * BOT_ENCRYPTION_KEY_PREVIOUS = old key, the app reads both (utils/encryption.js,
 * utils/token-encryption.js, core/ticket-transcripts.js) and writes only the new one.
 * This script rewrites what is still under the old key, so the previous key can be removed.
 *
 *   node scripts/reencrypt-bot-secrets.mjs                 dry run: counts only, writes nothing
 *   node scripts/reencrypt-bot-secrets.mjs --apply         re-encrypt, one transaction per table
 *   options: --tables a,b   only these tables
 *            --backup-dir D (default /home/death/migration/rotation/backups)
 *
 * What it finds (every caller of the three helpers stores one of these):
 *   svc   utils/encryption.js        JSON {"iv":hex,"encryptedData":hex,"authTag":hex}, as a whole
 *                                     column or nested (also JSON-escaped) inside a JSON column
 *   tok   utils/token-encryption.js  "ivB64:tagB64:ciphertextB64", whole column or inside JSON
 *   blob  core/ticket-transcripts.js ticket_transcripts.encrypted_blob + iv + auth_tag
 * Columns are found by content, not by a hand-kept list: every text/JSON column of every table
 * is searched, and a value counts only if AES-GCM authenticates it under one of the two keys.
 * Values are rewritten in place inside the text (the rest of a JSON document is untouched).
 *
 * Apply, per table: find candidate rows (no locks), then in one transaction lock those rows by
 * primary key, back the old values up to a mode-600 file, UPDATE each row guarded by its old
 * value, re-read it and check every value now decrypts with the current key to the same
 * plaintext, then commit. Any mismatch rolls the table back and stops the run. Re-running is
 * safe: values already under the current key are left alone.
 *
 * Never prints keys, plaintexts or ciphertexts; only table/column names and counts.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_BACKUP_DIR = '/home/death/migration/rotation/backups';
const TEXT_TYPES = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext', 'json']);
const MIN_COLUMN_LENGTH = 50;   // shortest tok value is 54 characters

// ── keys ────────────────────────────────────────────────────────────────────
function hexKey(raw) { return /^[0-9a-fA-F]{64}$/.test(raw || '') ? Buffer.from(raw, 'hex') : null; }
function tokKey(raw) {   // same derivation as utils/token-encryption.js keyFromRaw()
    if (!raw) return null;
    return hexKey(raw) || crypto.pbkdf2Sync(raw, 'tokes-bot-salt', 100000, 32, 'sha256');
}

/** { current: {hex, tok}, previous: {hex, tok} | null } from an env object. Throws on a bad current key. */
export function keysFromEnv(env) {
    const cur = env.BOT_ENCRYPTION_KEY;
    if (!hexKey(cur)) throw new Error('BOT_ENCRYPTION_KEY must be 64 hex characters');
    const prev = env.BOT_ENCRYPTION_KEY_PREVIOUS;
    if (prev && !hexKey(prev)) throw new Error('BOT_ENCRYPTION_KEY_PREVIOUS must be 64 hex characters when set');
    return {
        current: { hex: hexKey(cur), tok: tokKey(cur) },
        previous: prev && prev !== cur ? { hex: hexKey(prev), tok: tokKey(prev) } : null,
    };
}

// ── formats ─────────────────────────────────────────────────────────────────
// (\\*) captures the JSON escape prefix so {\"iv\":...} nested in a JSON string matches too.
const SVC_RE = /\{\s*(\\*)"iv\1"\s*:\s*\1"([0-9a-fA-F]{32})\1"\s*,\s*\1"encryptedData\1"\s*:\s*\1"([0-9a-fA-F]*)\1"\s*,\s*\1"authTag\1"\s*:\s*\1"([0-9a-fA-F]{32})\1"\s*\}/g;
const TOK_RE = /(?<![A-Za-z0-9+/=:])([A-Za-z0-9+/]{22}==):([A-Za-z0-9+/]{22}==):([A-Za-z0-9+/]+={0,2})(?![A-Za-z0-9+/=:])/g;

function gcmOpen(key, iv, tag, data) {
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]);
}
function gcmSeal(key, ivLen, plain) {
    const iv = crypto.randomBytes(ivLen);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([c.update(plain), c.final()]);
    return { iv, data, tag: c.getAuthTag() };
}
function tryOpen(key, iv, tag, data) { try { return gcmOpen(key, iv, tag, data); } catch { return null; } }

/** Which key opens it: { state: 'current'|'previous'|'undecryptable', plain } */
function classify(keys, kind, iv, tag, data) {
    const k = kind === 'tok' ? 'tok' : 'hex';
    let plain = tryOpen(keys.current[k], iv, tag, data);
    if (plain) return { state: 'current', plain };
    if (keys.previous) {
        plain = tryOpen(keys.previous[k], iv, tag, data);
        if (plain) return { state: 'previous', plain };
    }
    return { state: 'undecryptable', plain: null };
}

function emptyCounts() { return { values: 0, current: 0, previous: 0, undecryptable: 0 }; }
function addCounts(a, b) { for (const k of Object.keys(a)) a[k] += b[k] || 0; return a; }

/**
 * Scan one text value. With rewrite=true, values under the previous key are re-encrypted with
 * the current key in their own format. Returns { text, counts, plains } where plains lists the
 * decrypted plaintexts in order (null for undecryptable), used by the post-write check.
 */
export function processText(text, keys, { rewrite = false } = {}) {
    const counts = emptyCounts();
    const plains = [];
    if (typeof text !== 'string' || !text) return { text, counts, plains };
    const record = (r) => { counts.values++; counts[r.state]++; plains.push(r.plain ? r.plain.toString('base64') : null); };

    let out = text.replace(SVC_RE, (m, esc, ivHex, dataHex, tagHex) => {
        const r = classify(keys, 'svc', Buffer.from(ivHex, 'hex'), Buffer.from(tagHex, 'hex'), Buffer.from(dataHex, 'hex'));
        record(r);
        if (!rewrite || r.state !== 'previous') return m;
        const s = gcmSeal(keys.current.hex, 16, r.plain);
        const q = `${esc}"`;
        return `{${q}iv${q}:${q}${s.iv.toString('hex')}${q},${q}encryptedData${q}:${q}${s.data.toString('hex')}${q},${q}authTag${q}:${q}${s.tag.toString('hex')}${q}}`;
    });
    out = out.replace(TOK_RE, (m, ivB64, tagB64, dataB64) => {
        const iv = Buffer.from(ivB64, 'base64');
        const tag = Buffer.from(tagB64, 'base64');
        if (iv.length !== 16 || tag.length !== 16) return m;
        const r = classify(keys, 'tok', iv, tag, Buffer.from(dataB64, 'base64'));
        record(r);
        if (!rewrite || r.state !== 'previous') return m;
        const s = gcmSeal(keys.current.tok, 16, r.plain);
        return `${s.iv.toString('base64')}:${s.tag.toString('base64')}:${s.data.toString('base64')}`;
    });
    return { text: out, counts, plains };
}

/** ticket_transcripts row → { state, rewritten? } */
export function processTranscript(row, keys, { rewrite = false } = {}) {
    const r = classify(keys, 'blob', Buffer.from(row.iv), Buffer.from(row.auth_tag), Buffer.from(row.encrypted_blob));
    if (!rewrite || r.state !== 'previous') return { state: r.state, plain: r.plain };
    const s = gcmSeal(keys.current.hex, 12, r.plain);
    return { state: r.state, plain: r.plain, rewritten: { encrypted_blob: s.data, iv: s.iv, auth_tag: s.tag } };
}

// ── database access ─────────────────────────────────────────────────────────
const qi = (name) => `\`${String(name).replace(/`/g, '``')}\``;
function prefilter(columns) {
    return columns.map((c) => `(${qi(c)} LIKE '%encryptedData%' OR ${qi(c)} LIKE '%==:%==:%')`).join(' OR ');
}

/** The real data source over a mysql2 promise pool. Tests pass a fake with the same shape. */
export function mysqlSource(pool) {
    return {
        async listTables(only) {
            const [cols] = await pool.query(
                `SELECT c.TABLE_NAME t, c.COLUMN_NAME c, c.DATA_TYPE d, c.CHARACTER_MAXIMUM_LENGTH l
                   FROM information_schema.COLUMNS c
                   JOIN information_schema.TABLES tb ON tb.TABLE_SCHEMA = c.TABLE_SCHEMA AND tb.TABLE_NAME = c.TABLE_NAME
                  WHERE c.TABLE_SCHEMA = DATABASE() AND tb.TABLE_TYPE = 'BASE TABLE'
                  ORDER BY c.TABLE_NAME, c.ORDINAL_POSITION`);
            const [pks] = await pool.query(
                `SELECT TABLE_NAME t, COLUMN_NAME c FROM information_schema.KEY_COLUMN_USAGE
                  WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY TABLE_NAME, ORDINAL_POSITION`);
            const byTable = new Map();
            for (const r of cols) {
                if (only && !only.has(r.t)) continue;
                if (!TEXT_TYPES.has(String(r.d).toLowerCase())) continue;
                if (r.l != null && Number(r.l) < MIN_COLUMN_LENGTH) continue;
                if (!byTable.has(r.t)) byTable.set(r.t, { table: r.t, columns: [], pk: [] });
                byTable.get(r.t).columns.push(r.c);
            }
            for (const r of pks) if (byTable.has(r.t)) byTable.get(r.t).pk.push(r.c);
            const binaryHints = cols.filter((r) => /auth_?tag/i.test(r.c) && r.t !== 'ticket_transcripts'
                && (!only || only.has(r.t))).map((r) => `${r.t}.${r.c}`);
            return { tables: [...byTable.values()], binaryHints };
        },
        async candidateRows(t) {
            const sel = [...new Set([...t.pk, ...t.columns])].map(qi).join(', ');
            const [rows] = await pool.query(`SELECT ${sel} FROM ${qi(t.table)} WHERE ${prefilter(t.columns)}`);
            return rows;
        },
        async transcripts(only) {
            if (only && !only.has('ticket_transcripts')) return null;
            const [[x]] = await pool.query(`SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ticket_transcripts'`);
            if (!Number(x.n)) return null;
            const [rows] = await pool.query('SELECT id, encrypted_blob, iv, auth_tag FROM ticket_transcripts');
            return rows;
        },
    };
}

// ── dry run ─────────────────────────────────────────────────────────────────
/** Count values per table.column. Writes nothing. */
export async function dryRun(source, keys, { only = null } = {}) {
    const report = { columns: {}, totals: emptyCounts(), noPrimaryKey: [], binaryHints: [] };
    const { tables, binaryHints } = await source.listTables(only);
    report.binaryHints = binaryHints;
    for (const t of tables) {
        const rows = await source.candidateRows(t);
        for (const row of rows) {
            for (const c of t.columns) {
                const { counts } = processText(row[c] == null ? null : String(row[c]), keys);
                if (!counts.values) continue;
                const key = `${t.table}.${c}`;
                report.columns[key] = addCounts(report.columns[key] || emptyCounts(), counts);
                addCounts(report.totals, counts);
            }
        }
        const hit = Object.keys(report.columns).some((k) => k.startsWith(`${t.table}.`));
        if (hit && !t.pk.length) report.noPrimaryKey.push(t.table);
    }
    const tr = await source.transcripts(only);
    if (tr) {
        const counts = emptyCounts();
        for (const row of tr) { const { state } = processTranscript(row, keys); counts.values++; counts[state]++; }
        if (counts.values) {
            report.columns['ticket_transcripts.encrypted_blob'] = counts;
            addCounts(report.totals, counts);
        }
    }
    return report;
}

// ── apply ───────────────────────────────────────────────────────────────────
function writeBackup(dir, table, payload) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
    const file = path.join(dir, `reencrypt-${stamp}-${table}.json`);
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
        fs.writeSync(fd, JSON.stringify(payload));
        fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.chmodSync(file, 0o600);
    return file;
}
const bufJson = (v) => (Buffer.isBuffer(v) ? { base64: v.toString('base64') } : v);

async function applyTextTable(pool, t, keys, backupDir) {
    const candidates = await mysqlSource(pool).candidateRows(t);
    const targets = candidates.filter((row) => t.columns.some((c) => processText(row[c] == null ? null : String(row[c]), keys).counts.previous > 0));
    if (!targets.length) return { table: t.table, rows: 0 };
    if (!t.pk.length) throw new Error(`${t.table}: has values under the previous key but no primary key; handle it by hand`);

    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const where = t.pk.map((k) => `${qi(k)} = ?`).join(' AND ');
        const sel = [...new Set([...t.pk, ...t.columns])].map(qi).join(', ');
        const plan = [];
        for (const cand of targets) {
            const [[row]] = await conn.query(`SELECT ${sel} FROM ${qi(t.table)} WHERE ${where} FOR UPDATE`, t.pk.map((k) => cand[k]));
            if (!row) continue;   // deleted meanwhile
            for (const c of t.columns) {
                const old = row[c] == null ? null : String(row[c]);
                const res = processText(old, keys, { rewrite: true });
                if (res.counts.previous) plan.push({ pk: t.pk.map((k) => row[k]), column: c, old, next: res.text, plains: res.plains });
            }
        }
        if (!plan.length) { await conn.commit(); return { table: t.table, rows: 0 }; }

        const backup = writeBackup(backupDir, t.table, {
            table: t.table, primaryKey: t.pk, createdAt: new Date().toISOString(),
            note: 'Values as they were before scripts/reencrypt-bot-secrets.mjs --apply (encrypted with the previous key).',
            rows: plan.map((p) => ({ pk: p.pk.map(bufJson), column: p.column, value: p.old })),
        });

        for (const p of plan) {
            const [r] = await conn.query(`UPDATE ${qi(t.table)} SET ${qi(p.column)} = ? WHERE ${where} AND ${qi(p.column)} = ?`, [p.next, ...p.pk, p.old]);
            if (r.affectedRows !== 1) throw new Error(`${t.table}.${p.column}: guarded update matched ${r.affectedRows} rows`);
        }
        for (const p of plan) {
            const [[row]] = await conn.query(`SELECT ${qi(p.column)} v FROM ${qi(t.table)} WHERE ${where}`, p.pk);
            const check = processText(row?.v == null ? null : String(row.v), { current: keys.current, previous: null });
            const ok = check.counts.previous === 0
                && check.plains.length === p.plains.length
                && check.plains.every((x, i) => x === p.plains[i] || (p.plains[i] === null && x === null));
            if (!ok) throw new Error(`${t.table}.${p.column}: post-write check failed; rolled back`);
        }
        await conn.commit();
        return { table: t.table, rows: plan.length, backup };
    } catch (e) {
        try { await conn.rollback(); } catch { /* already failed */ }
        throw e;
    } finally { conn.release(); }
}

async function applyTranscripts(pool, keys, backupDir) {
    const [all] = await pool.query('SELECT id, encrypted_blob, iv, auth_tag FROM ticket_transcripts');
    const ids = all.filter((r) => processTranscript(r, keys).state === 'previous').map((r) => r.id);
    if (!ids.length) return { table: 'ticket_transcripts', rows: 0 };
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const plan = [];
        for (const id of ids) {
            const [[row]] = await conn.query('SELECT id, encrypted_blob, iv, auth_tag FROM ticket_transcripts WHERE id = ? FOR UPDATE', [id]);
            if (!row) continue;
            const res = processTranscript(row, keys, { rewrite: true });
            if (res.rewritten) plan.push({ row, next: res.rewritten, plain: res.plain });
        }
        if (!plan.length) { await conn.commit(); return { table: 'ticket_transcripts', rows: 0 }; }
        const backup = writeBackup(backupDir, 'ticket_transcripts', {
            table: 'ticket_transcripts', primaryKey: ['id'], createdAt: new Date().toISOString(),
            rows: plan.map(({ row }) => ({ id: row.id, encrypted_blob: bufJson(row.encrypted_blob), iv: bufJson(row.iv), auth_tag: bufJson(row.auth_tag) })),
        });
        for (const { row, next } of plan) {
            const [r] = await conn.query('UPDATE ticket_transcripts SET encrypted_blob = ?, iv = ?, auth_tag = ? WHERE id = ? AND iv = ? AND auth_tag = ?',
                [next.encrypted_blob, next.iv, next.auth_tag, row.id, row.iv, row.auth_tag]);
            if (r.affectedRows !== 1) throw new Error(`ticket_transcripts id ${row.id}: guarded update matched ${r.affectedRows} rows`);
        }
        for (const { row, plain } of plan) {
            const [[after]] = await conn.query('SELECT encrypted_blob, iv, auth_tag FROM ticket_transcripts WHERE id = ?', [row.id]);
            const check = processTranscript(after, { current: keys.current, previous: null });
            if (check.state !== 'current' || !check.plain.equals(plain)) throw new Error(`ticket_transcripts id ${row.id}: post-write check failed; rolled back`);
        }
        await conn.commit();
        return { table: 'ticket_transcripts', rows: plan.length, backup };
    } catch (e) {
        try { await conn.rollback(); } catch { /* already failed */ }
        throw e;
    } finally { conn.release(); }
}

// ── cli ─────────────────────────────────────────────────────────────────────
export function parseArgs(argv) {
    const o = { apply: false, only: null, backupDir: DEFAULT_BACKUP_DIR };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--apply') o.apply = true;
        else if (a === '--dry-run') o.apply = false;
        else if (a === '--tables') o.only = new Set(String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean));
        else if (a === '--backup-dir') o.backupDir = argv[++i];
        else throw new Error(`unknown argument: ${a}`);
    }
    return o;
}

export function formatReport(report) {
    const lines = ['column                                                   values  current  previous  undecryptable'];
    for (const [k, c] of Object.entries(report.columns).sort()) {
        lines.push(`${k.padEnd(56)} ${String(c.values).padStart(7)}  ${String(c.current).padStart(7)}  ${String(c.previous).padStart(8)}  ${String(c.undecryptable).padStart(13)}`);
    }
    const t = report.totals;
    lines.push(`${'TOTAL'.padEnd(56)} ${String(t.values).padStart(7)}  ${String(t.current).padStart(7)}  ${String(t.previous).padStart(8)}  ${String(t.undecryptable).padStart(13)}`);
    if (report.noPrimaryKey.length) lines.push(`no primary key (not rewritable by this script): ${report.noPrimaryKey.join(', ')}`);
    if (report.binaryHints.length) lines.push(`binary auth_tag columns outside ticket_transcripts (check by hand): ${report.binaryHints.join(', ')}`);
    return lines.join('\n');
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const dotenv = (await import('dotenv')).default;
    dotenv.config({ path: path.join(root, '.env') });
    const keys = keysFromEnv(process.env);
    const { default: pool } = await import('../utils/db.js');
    try {
        if (!keys.previous) console.log('BOT_ENCRYPTION_KEY_PREVIOUS is not set: nothing can be under a previous key; counting only.');
        const report = await dryRun(mysqlSource(pool), keys, { only: opts.only });
        console.log(formatReport(report));
        if (!opts.apply) { console.log('\ndry run: nothing written. Re-run with --apply to re-encrypt the "previous" values.'); return; }
        if (!keys.previous || !report.totals.previous) { console.log('\nnothing to re-encrypt.'); return; }

        const { tables } = await mysqlSource(pool).listTables(opts.only);
        const touched = new Set(Object.entries(report.columns).filter(([, c]) => c.previous > 0).map(([k]) => k.split('.')[0]));
        for (const t of tables) {
            if (!touched.has(t.table)) continue;
            const r = await applyTextTable(pool, t, keys, opts.backupDir);
            console.log(`${t.table}: re-encrypted ${r.rows} value(s)${r.backup ? `; backup ${r.backup}` : ''}`);
        }
        if (touched.has('ticket_transcripts')) {
            const r = await applyTranscripts(pool, keys, opts.backupDir);
            console.log(`ticket_transcripts: re-encrypted ${r.rows} row(s)${r.backup ? `; backup ${r.backup}` : ''}`);
        }
        const after = await dryRun(mysqlSource(pool), keys, { only: opts.only });
        console.log(`\nafter apply:\n${formatReport(after)}`);
        if (after.totals.previous) { process.exitCode = 2; console.log('some values are still under the previous key (written meanwhile?): run --apply again.'); }
    } finally {
        await pool.end().catch(() => {});
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    main().catch((e) => { console.error(`reencrypt-bot-secrets: ${e.message}`); process.exit(1); });
}
