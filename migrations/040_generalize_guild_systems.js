/**
 * Migration 040: Generalize Guild Systems
 *
 * - Creates self_promo_config table (config-driven self-promo per guild)
 * - Adds edit_on_end column to subscriptions and live_announcements
 * (It also filled in one server's channel; that is done, and a new copy does not need it.)
 */

export async function up(db) {
    // 1. Create self_promo_config table
    await db.execute(`
        CREATE TABLE IF NOT EXISTS self_promo_config (
            guild_id VARCHAR(20) PRIMARY KEY,
            enabled TINYINT(1) DEFAULT 0,
            channel_id VARCHAR(20),
            allowed_platforms JSON,
            auto_subscribe TINYINT(1) DEFAULT 1,
            delete_invalid TINYINT(1) DEFAULT 1,
            dm_on_track TINYINT(1) DEFAULT 1,
            dm_on_already_tracked TINYINT(1) DEFAULT 1,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // 2. Add edit_on_end to subscriptions
    await db.execute(`
        ALTER TABLE subscriptions ADD COLUMN edit_on_end TINYINT(1) DEFAULT 0 AFTER delete_on_end
    `);

    // 3. Add edit_on_end to live_announcements
    await db.execute(`
        ALTER TABLE live_announcements ADD COLUMN edit_on_end TINYINT(1) DEFAULT 0
    `);

    console.log('[Migration 040] Generalized guild systems - self_promo_config created, edit_on_end added');
}

export async function down(db) {
    await db.execute('DROP TABLE IF EXISTS self_promo_config');
    await db.execute('ALTER TABLE subscriptions DROP COLUMN edit_on_end');
    await db.execute('ALTER TABLE live_announcements DROP COLUMN edit_on_end');
    console.log('[Migration 040] Rolled back - self_promo_config dropped, edit_on_end removed');
}
