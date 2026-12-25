/**
 * Migration 554: verify_config.panel_title / panel_text hold what Discord allows in an embed — a 256-character title
 * and a 4,096-character description — instead of 100 / 1,000. Servers put their full rules in the "I agree" panel,
 * and 1,000 characters cut most rule lists in half. Validation lives in core/verification-logic.js (PANEL_LIMITS).
 */
async function columnType(db, column) {
    const [rows] = await db.query('SHOW COLUMNS FROM verify_config LIKE ?', [column]);
    return rows[0]?.Type?.toLowerCase() || null;
}

export async function up(db) {
    if ((await columnType(db, 'panel_title')) !== 'varchar(256)') {
        await db.query('ALTER TABLE verify_config MODIFY panel_title VARCHAR(256) NULL');
    }
    if ((await columnType(db, 'panel_text')) !== 'text') {
        await db.query('ALTER TABLE verify_config MODIFY panel_text TEXT NULL');
    }
}

export async function down(db) {
    // Narrow back only when nothing would be cut off.
    const [[long]] = await db.query(
        'SELECT COUNT(*) AS n FROM verify_config WHERE CHAR_LENGTH(panel_title) > 100 OR CHAR_LENGTH(panel_text) > 1000');
    if (Number(long.n) > 0) return;
    await db.query('ALTER TABLE verify_config MODIFY panel_title VARCHAR(100) NULL');
    await db.query('ALTER TABLE verify_config MODIFY panel_text VARCHAR(1000) NULL');
}

export default { up, down };
