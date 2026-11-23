#!/usr/bin/env node
/*
 * Seal plaintext secrets at rest (privacy 2026-11-22; run after migration 498). For each column below, every value that
 * is not sealed yet is sealed with utils/secret-field.js (AES-256-GCM, BOT_ENCRYPTION_KEY), its lookup hash is set
 * where the column has one, and the sealed value is opened again and compared before the row is written.
 *
 *   node scripts/privacy/seal-secrets.mjs --dry-run                 counts only
 *   node scripts/privacy/seal-secrets.mjs --backup-dir=<dir>        back up the plaintext rows to <dir>/sealed-secrets-
 *                                                                   plaintext.json (mode 600, refused if it exists), then seal
 *
 * Never prints a value: counts only. The backup file holds the plaintext; delete it once the sealed values are checked.
 * Also seals the Discord access token kept in dashboard sessions (tokes_web_sessions.data, passport.user.accessToken)
 * the way dashboard/config/session-user.js stores it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sealSecret, openSecret, isSealed, lookupHash } from '../../utils/secret-field.js';
import { SEALED_TOKEN_FIELD } from '../../dashboard/config/session-user.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const backupDir = (args.find((a) => a.startsWith('--backup-dir=')) || '').slice('--backup-dir='.length);
if (!dryRun && !backupDir) { console.error('Give --dry-run or --backup-dir=<dir>'); process.exit(2); }

/** [table, key columns, secret column, hash column or null] */
export const COLUMNS = [
    ['webhook_config', ['guild_id', 'webhook_id'], 'webhook_url', null],
    ['channel_settings', ['channel_id', 'guild_id'], 'webhook_url', null],
    ['stream_destinations', ['id'], 'dest_stream_key', null],
    ['stream_keys', ['id'], 'stream_key', 'stream_key_hash'],
    ['kofi_config', ['guild_id'], 'webhook_token', 'webhook_token_hash'],
    ['takeover_questionnaire_links', ['token'], 'token', 'token_hash'],
];

const pool = (await import('../../utils/db.js')).default;
const counts = {};
try {
    // 1. Read everything that needs sealing.
    const todo = [];
    for (const [table, keys, col, hash] of COLUMNS) {
        const [rows] = await pool.query(
            `SELECT ${keys.map((k) => `\`${k}\``).join(', ')}, \`${col}\` AS v FROM \`${table}\` WHERE \`${col}\` IS NOT NULL AND \`${col}\` <> '' AND \`${col}\` NOT LIKE 'enc1:%'`);
        counts[`${table}.${col}`] = { plaintext: rows.length };
        for (const r of rows) todo.push({ table, keys, col, hash, key: Object.fromEntries(keys.map((k) => [k, r[k]])), value: r.v });
    }
    const [sessions] = await pool.query("SELECT session_id, data FROM tokes_web_sessions WHERE data LIKE '%\"accessToken\"%' AND expires_at > NOW()");
    const sessionTodo = [];
    for (const s of sessions) {
        try {
            const d = JSON.parse(s.data);
            if (d?.passport?.user?.accessToken) sessionTodo.push({ session_id: s.session_id, data: d });
        } catch { /* not JSON: leave it */ }
    }
    counts['tokes_web_sessions.data(passport accessToken)'] = { plaintext: sessionTodo.length };

    if (dryRun) { console.log(JSON.stringify({ dryRun: true, counts }, null, 1)); process.exit(0); }

    // 2. Back up the plaintext rows first (mode 600, never overwrite).
    fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    const file = path.join(backupDir, 'sealed-secrets-plaintext.json');
    const fd = fs.openSync(file, 'wx', 0o600);
    fs.writeSync(fd, JSON.stringify({
        written: new Date().toISOString(),
        note: 'Plaintext secrets before sealing (privacy 2026-11-22). Delete after the sealed values are verified.',
        rows: todo.map(({ table, col, key, value }) => ({ table, column: col, key, value })),
        sessions: sessionTodo.map(({ session_id, data }) => ({ session_id, accessToken: data.passport.user.accessToken })),
    }));
    fs.closeSync(fd);
    fs.chmodSync(file, 0o600);
    console.log(`backup written (${todo.length} row(s), ${sessionTodo.length} session(s)), mode 600`);

    // 3. Seal, check it opens to the same value, write.
    for (const t of todo) {
        const sealed = await sealSecret(t.value);
        if (!isSealed(sealed) || (await openSecret(sealed)) !== t.value) throw new Error(`${t.table}.${t.col}: round trip failed; stopped`);
        const sets = [`\`${t.col}\` = ?`];
        const params = [sealed];
        if (t.hash) { sets.push(`\`${t.hash}\` = ?`); params.push(lookupHash(t.value)); }
        const where = t.keys.map((k) => `\`${k}\` = ?`).join(' AND ');
        const [r] = await pool.query(`UPDATE \`${t.table}\` SET ${sets.join(', ')} WHERE ${where} AND \`${t.col}\` = ?`, [...params, ...t.keys.map((k) => t.key[k]), t.value]);
        const c = counts[`${t.table}.${t.col}`];
        c.sealed = (c.sealed || 0) + r.affectedRows;
    }
    for (const s of sessionTodo) {
        const { accessToken, ...rest } = s.data.passport.user;
        const sealed = await sealSecret(accessToken);
        if ((await openSecret(sealed)) !== accessToken) throw new Error('session token round trip failed; stopped');
        s.data.passport.user = { ...rest, [SEALED_TOKEN_FIELD]: sealed };
        const [r] = await pool.query('UPDATE tokes_web_sessions SET data = ? WHERE session_id = ?', [JSON.stringify(s.data), s.session_id]);
        const c = counts['tokes_web_sessions.data(passport accessToken)'];
        c.sealed = (c.sealed || 0) + r.affectedRows;
    }

    // 4. Verify: nothing plaintext left, and every sealed value opens.
    for (const [table, , col] of COLUMNS) {
        const [[{ n }]] = await pool.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE \`${col}\` IS NOT NULL AND \`${col}\` <> '' AND \`${col}\` NOT LIKE 'enc1:%'`);
        const [sealedRows] = await pool.query(`SELECT \`${col}\` AS v FROM \`${table}\` WHERE \`${col}\` LIKE 'enc1:%'`);
        let opens = 0;
        for (const r of sealedRows) { try { await openSecret(r.v); opens++; } catch { /* counted below */ } }
        Object.assign(counts[`${table}.${col}`], { plaintextLeft: Number(n), sealedTotal: sealedRows.length, opens });
    }
    console.log(JSON.stringify({ counts }, null, 1));
} finally {
    await pool.end().catch(() => {});
}
