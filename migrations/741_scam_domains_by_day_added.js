/**
 * Migration 741: an index to find the scam domains that were added since a time.
 *
 * /api/public/threats/domains asks for phishing_domains.added_at now (dashboard/routes/public/threats.js). The table has about
 * 430,000 rows and only an index on last_seen_at. Without this index the answer is the same, but the whole table is read for it.
 *
 * Re-runnable: added only when missing.
 */
const NAME = 'idx_added_at';

async function has(db) {
    const [rows] = await db.query(
        "SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'phishing_domains' AND INDEX_NAME = ? LIMIT 1", [NAME]);
    return rows.length > 0;
}

export async function up(db) {
    if (!(await has(db))) await db.query(`ALTER TABLE phishing_domains ADD INDEX ${NAME} (added_at)`);
}

export async function down(db) {
    if (await has(db)) await db.query(`ALTER TABLE phishing_domains DROP INDEX ${NAME}`);
}

export default { up, down };
