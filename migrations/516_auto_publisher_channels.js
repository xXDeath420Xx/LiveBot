/**
 * Migration 516 — auto-publish chosen channels only (a server's takeover, part 2).
 *
 * auto_publisher_config.channel_ids: a JSON array of announcement channel ids. When set, only messages in those
 * channels are published; NULL (every existing row) = every announcement channel, as before, so no other server
 * sees a change. Read by core/auto-publisher.js through core/auto-publisher-rules.js; set by
 * /alerts autopublish add-channel / remove-channel / all-channels and the dashboard's Utilities page.
 *
 * Additive and idempotent (ADD COLUMN IF NOT EXISTS). Skipped where the table does not exist.
 */
async function hasTable(db) {
    const [t] = await db.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auto_publisher_config'");
    return t.length > 0;
}

export async function up(db) {
    if (!(await hasTable(db))) return;
    await db.query('ALTER TABLE auto_publisher_config ADD COLUMN IF NOT EXISTS channel_ids JSON NULL DEFAULT NULL');
}

export async function down(db) {
    if (!(await hasTable(db))) return;
    await db.query('ALTER TABLE auto_publisher_config DROP COLUMN IF EXISTS channel_ids');
}

export default { up, down };
