/**
 * Migration 535: who is pinged when a review alert is posted (core/message-threats.js postCard).
 *
 *   phishing_config.review_ping_roles   TEXT NULL   JSON array of role ids, mentioned on every review alert
 *   phishing_config.review_ping_users   TEXT NULL   JSON array of member ids, mentioned on every review alert
 *
 * A review alert is a card that waits for a decision (Ban / Dismiss): AI moderation, obfuscated URLs, AutoMod
 * escalation, QR / image rules. They were posted with every mention suppressed, so a moderator only saw one by
 * opening the channel. Set on Moderation -> Message threats -> Evidence channel. NULL (every existing row) pings
 * nobody, as before. The ids are chosen by the server's own admins, like everyone_allowed_roles.
 *
 * Idempotent: each column is added only when information_schema says it is missing; a database without
 * phishing_config is left alone. down() drops them.
 */
const TABLE = 'phishing_config';
const COLUMNS = ['review_ping_roles', 'review_ping_users'];

async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

async function hasColumn(db, table, column) {
    const [rows] = await db.query(
        'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    return rows.length > 0;
}

export async function up(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) { console.log(`535: ${table} does not exist; nothing to do`); return; }
    for (const col of COLUMNS) {
        if (!(await hasColumn(db, table, col))) await db.query(`ALTER TABLE \`${table}\` ADD COLUMN \`${col}\` TEXT NULL DEFAULT NULL`);
    }
}

export async function down(db, table = TABLE) {
    if (!/^[a-z0-9_]{1,64}$/.test(table)) throw new Error('bad table name');
    if (!(await hasTable(db, table))) return;
    for (const col of COLUMNS) {
        if (await hasColumn(db, table, col)) await db.query(`ALTER TABLE \`${table}\` DROP COLUMN \`${col}\``);
    }
}

export default { up, down };
