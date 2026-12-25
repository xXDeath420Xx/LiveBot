/**
 * Migration 555 (2026-12-25): anti-purge, a fifth anti-nuke limit on the existing anti_nuke_config row.
 *
 *   max_message_deletes   messages one actor may delete within 5 minutes before anti-nuke acts (default 100). Counted
 *                         in messages, not actions: one bulk delete of 100 messages counts 100. From the audit log
 *                         (events/guildAuditLogEntryCreate.js MessageBulkDelete and MessageDelete); our own bots, the
 *                         server owner, the bot owner and the anti-nuke trusted list are never counted, as for the
 *                         other four limits (core/anti-nuke-logic.js).
 *
 * No personal data. Safe to re-run. Run: npm run migrate -- 555_anti_purge.js
 */
export const COLUMNS = [
    ['max_message_deletes', 'INT NOT NULL DEFAULT 100'],
];

async function hasColumn(pool, table, column) {
    const [rows] = await pool.query(
        'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]);
    return rows.length > 0;
}

export async function up(pool) {
    for (const [c, def] of COLUMNS) {
        if (!(await hasColumn(pool, 'anti_nuke_config', c))) await pool.query(`ALTER TABLE anti_nuke_config ADD COLUMN ${c} ${def}`);
    }
}

export async function down(pool) {
    for (const [c] of COLUMNS) {
        if (await hasColumn(pool, 'anti_nuke_config', c)) await pool.query(`ALTER TABLE anti_nuke_config DROP COLUMN ${c}`);
    }
}

export default { up, down, COLUMNS };
