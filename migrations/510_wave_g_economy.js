/**
 * Migration 510: stream bot Wave G, point games and the economy (core/stream-bot/economy, wave-g-report.md). Additive only.
 *
 *   stream_bot_point_holds     escrow: points held for an open bet (status open → committed or released). Open holds are given
 *                              back at start-up. Kept 30 days after they were made (data_retention_policy).
 *   stream_bot_inventory       store items a viewer owns and has not used (!inventory, !use, !trade), per person
 *   stream_bot_tier_grants     loyalty tiers given by hand or by an automation, with an optional end date
 *   stream_bot_pass_progress   free season pass XP and the tier reached, per person and season (kept 400 days)
 *   stream_bot_store_items     + delivery ('now' | 'inventory' | 'manual'), restock_to, restock_hours, restocked_at
 *   tokes_giveaway_entries     + claim_status ('claimed' | 'forfeit'): the "winner must answer in time or it is drawn again" mode
 *   tokes_global_command_config  the fun defaults pack (8ball, lovemeter, vanish, winner, emotes): channel bot built-ins that, like
 *                              the Wave A ones, are OFF in every channel until switched on (command-registry.js builtinOn)
 * Viewer rows reference stream_bot_viewers (FK cascade: deleting a viewer's records deletes these too) and every row the stream bot
 * profile (FK cascade). Points have no cash value: nothing here records money. Idempotent.
 */
async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
const RETENTION = [
    ['stream_bot_point_holds', 'created_at', 30, 'Wave G held bets (migration 510): open, committed or given back; open ones are given back at start-up'],
    ['stream_bot_pass_progress', 'updated_at', 400, 'Wave G season pass XP per viewer and season (migration 510)'],
];
export const FUN_DEFAULTS = Object.freeze([
    ['8ball', '["eightball","ask8"]', 'fun', 'Ask the magic 8-ball a yes or no question', 10],
    ['lovemeter', '["love"]', 'fun', 'How much two people love each other (just for fun)', 10],
    ['vanish', '["selftimeout"]', 'fun', 'Time yourself out for a moment to clear your messages (Twitch)', 30],
    ['winner', '["randomchatter"]', 'fun', 'Pick a random viewer who chatted recently (mods)', 10],
    ['emotes', '[]', 'fun', 'This channel\'s own emotes (Twitch)', 30],
]);

/** The four tables under a prefix (tests use a throwaway one; constraint names carry it so they never clash). */
export function economyDdl(prefix = 'stream_bot_') {
    const t = (n) => `\`${prefix}${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('point_holds')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            viewer_id BIGINT UNSIGNED NOT NULL,
            amount BIGINT UNSIGNED NOT NULL,
            kind VARCHAR(16) NOT NULL,
            ref VARCHAR(64) NULL,
            status VARCHAR(10) NOT NULL DEFAULT 'open',
            note VARCHAR(200) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            settled_at DATETIME NULL DEFAULT NULL,
            PRIMARY KEY (id),
            KEY idx_profile_status (profile_id, status),
            KEY idx_status (status),
            KEY idx_viewer (viewer_id),
            KEY idx_created (created_at),
            CONSTRAINT ${prefix}fk_sb_holds_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE,
            CONSTRAINT ${prefix}fk_sb_holds_viewer FOREIGN KEY (viewer_id) REFERENCES ${t('viewers')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('inventory')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            viewer_id BIGINT UNSIGNED NOT NULL,
            item_id BIGINT UNSIGNED NULL,
            item_name VARCHAR(60) NOT NULL,
            qty INT UNSIGNED NOT NULL DEFAULT 1,
            source VARCHAR(10) NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_owner_item (profile_id, viewer_id, item_name),
            KEY idx_viewer (viewer_id),
            CONSTRAINT ${prefix}fk_sb_inventory_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE,
            CONSTRAINT ${prefix}fk_sb_inventory_viewer FOREIGN KEY (viewer_id) REFERENCES ${t('viewers')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('tier_grants')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            viewer_id BIGINT UNSIGNED NOT NULL,
            tier_key VARCHAR(20) NOT NULL,
            expires_at DATETIME NULL DEFAULT NULL,
            granted_by VARCHAR(100) NULL,
            created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_viewer_tier (profile_id, viewer_id, tier_key),
            KEY idx_viewer (viewer_id),
            CONSTRAINT ${prefix}fk_sb_tier_grants_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE,
            CONSTRAINT ${prefix}fk_sb_tier_grants_viewer FOREIGN KEY (viewer_id) REFERENCES ${t('viewers')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('pass_progress')} (
            id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
            profile_id BIGINT UNSIGNED NOT NULL,
            viewer_id BIGINT UNSIGNED NOT NULL,
            season VARCHAR(20) NOT NULL,
            xp INT UNSIGNED NOT NULL DEFAULT 0,
            tier SMALLINT NOT NULL DEFAULT -1,
            badge VARCHAR(30) NULL,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (id),
            UNIQUE KEY uq_viewer_season (profile_id, viewer_id, season),
            KEY idx_season (profile_id, season, xp),
            KEY idx_viewer (viewer_id),
            KEY idx_updated (updated_at),
            CONSTRAINT ${prefix}fk_sb_pass_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE,
            CONSTRAINT ${prefix}fk_sb_pass_viewer FOREIGN KEY (viewer_id) REFERENCES ${t('viewers')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
    ];
}
/** The store item columns (delivery, refill) on a store items table of that prefix. */
export const storeItemColumnsSql = (prefix = 'stream_bot_') => `ALTER TABLE \`${prefix}store_items\`
            ADD COLUMN IF NOT EXISTS delivery VARCHAR(10) NOT NULL DEFAULT 'now',
            ADD COLUMN IF NOT EXISTS restock_to INT NULL DEFAULT NULL,
            ADD COLUMN IF NOT EXISTS restock_hours SMALLINT UNSIGNED NULL DEFAULT NULL,
            ADD COLUMN IF NOT EXISTS restocked_at TIMESTAMP NULL DEFAULT NULL`;
export const ECONOMY_TABLES = Object.freeze(['point_holds', 'inventory', 'tier_grants', 'pass_progress']);

export async function up(db) {
    for (const sql of economyDdl('stream_bot_')) await db.query(sql);
    if (await hasTable(db, 'stream_bot_store_items')) await db.query(storeItemColumnsSql('stream_bot_'));
    if (await hasTable(db, 'tokes_giveaway_entries')) {
        await db.query('ALTER TABLE tokes_giveaway_entries ADD COLUMN IF NOT EXISTS claim_status VARCHAR(10) NULL DEFAULT NULL');
    }
    if (await hasTable(db, 'tokes_global_command_config')) {
        for (const [key, aliases, category, description, cooldown] of FUN_DEFAULTS) {
            await db.query(`INSERT IGNORE INTO tokes_global_command_config
                (command_key, is_enabled, default_aliases, default_response, category, description, cooldown_default, mod_only, broadcaster_only)
                VALUES (?, 1, ?, NULL, ?, ?, ?, ?, 0)`, [key, aliases, category, description, cooldown, key === 'winner' ? 1 : 0]);
        }
    }
    if (await hasTable(db, 'data_retention_policy')) {
        for (const [table, col, days, notes] of RETENTION) {
            await db.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), notes = VALUES(notes)`, [table, col, days, notes]);
        }
    }
}

export async function down(db) {
    if (await hasTable(db, 'data_retention_policy')) await db.query('DELETE FROM data_retention_policy WHERE table_name IN (?)', [RETENTION.map((r) => r[0])]);
    if (await hasTable(db, 'tokes_global_command_config')) await db.query('DELETE FROM tokes_global_command_config WHERE command_key IN (?)', [FUN_DEFAULTS.map((r) => r[0])]);
    if (await hasTable(db, 'tokes_giveaway_entries')) await db.query('ALTER TABLE tokes_giveaway_entries DROP COLUMN IF EXISTS claim_status');
    if (await hasTable(db, 'stream_bot_store_items')) {
        await db.query('ALTER TABLE stream_bot_store_items DROP COLUMN IF EXISTS delivery, DROP COLUMN IF EXISTS restock_to, DROP COLUMN IF EXISTS restock_hours, DROP COLUMN IF EXISTS restocked_at');
    }
    for (const t of ['stream_bot_pass_progress', 'stream_bot_tier_grants', 'stream_bot_inventory', 'stream_bot_point_holds']) await db.query(`DROP TABLE IF EXISTS ${t}`);
}

export default { up, down, RETENTION, FUN_DEFAULTS, economyDdl, storeItemColumnsSql, ECONOMY_TABLES };
