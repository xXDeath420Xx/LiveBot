#!/usr/bin/env node
/*
 * Save SHOW CREATE TABLE for every table migration 499 converts (not utf8mb4_unicode_ci / utf8mb4_bin) and the tables
 * migration 498 widens, before running them: definitions only, no data.
 *   node scripts/privacy/save-table-definitions.mjs --out=<file>   (written mode 600; refused if it exists)
 */
import fs from 'node:fs';

const out = (process.argv.find((a) => a.startsWith('--out=')) || '').slice(6);
if (!out) { console.error('Give --out=<file>'); process.exit(2); }
const pool = (await import('../../utils/db.js')).default;
try {
    const [rows] = await pool.query(
        `SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'
            AND (TABLE_COLLATION NOT IN ('utf8mb4_unicode_ci', 'utf8mb4_bin')
                 OR TABLE_NAME IN ('stream_keys', 'stream_destinations', 'kofi_config', 'takeover_questionnaire_links', 'webhook_config', 'channel_settings', 'guilds'))
          ORDER BY TABLE_NAME`);
    const parts = [`-- Table definitions saved ${new Date().toISOString()} before migrations 497-499 (privacy 2026-11-22)\n`];
    for (const { t } of rows) {
        const [[r]] = await pool.query(`SHOW CREATE TABLE \`${t}\``);
        parts.push(`${r['Create Table']};\n`);
    }
    const fd = fs.openSync(out, 'wx', 0o600);
    fs.writeSync(fd, parts.join('\n'));
    fs.closeSync(fd);
    console.log(`${rows.length} table definition(s) saved`);
} finally {
    await pool.end().catch(() => {});
}
