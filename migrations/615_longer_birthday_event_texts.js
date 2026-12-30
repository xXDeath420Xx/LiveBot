/**
 * Migration 615: The birthday message and the message of the event calendar can be up to 2,000 characters long, as their
 * pages say. Saving more than 500 ended in an error.
 *
 * birthday_config.message_template and event_schedule_config.custom_message, VARCHAR(500) to VARCHAR(2000).
 * Re-runnable: a column that is already long enough is left alone.
 */
const TEXTS = [['birthday_config', 'message_template'], ['event_schedule_config', 'custom_message']];
const LENGTH = 2000;

async function lengthOf(db, table, column) {
    const [rows] = await db.query(
        `SELECT CHARACTER_MAXIMUM_LENGTH AS n FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, column]);
    return rows[0] ? Number(rows[0].n) : null;
}

export async function up(db) {
    for (const [table, column] of TEXTS) {
        const now = await lengthOf(db, table, column);
        if (now !== null && now < LENGTH) await db.query(`ALTER TABLE \`${table}\` MODIFY \`${column}\` VARCHAR(${LENGTH}) DEFAULT NULL`);
    }
}

export async function down(db) {
    // Narrow back only when nothing would be cut off.
    for (const [table, column] of TEXTS) {
        const [[long]] = await db.query(`SELECT COUNT(*) AS n FROM \`${table}\` WHERE CHAR_LENGTH(\`${column}\`) > 500`);
        if (Number(long.n) === 0) await db.query(`ALTER TABLE \`${table}\` MODIFY \`${column}\` VARCHAR(500) DEFAULT NULL`);
    }
}

export default { up, down };
