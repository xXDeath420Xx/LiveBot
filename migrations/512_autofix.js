/**
 * Migration 512: auto-fix store. Additive only. Idempotent.
 *
 *   autofix_runs   one row per daily auto-fix run: which days it looked at, the candidate error signatures it picked
 *                  (candidates JSON; propose validates Claude's answer against this list), how it ended.
 *   autofix_items  one row per investigated signature: the verdict, the proposed fix (branch, sha, files, tests) and what the
 *                  owner decided in Discord. Signatures use utf8mb4_bin so matching is exact and emoji-safe.
 * Both tables are kept 400 days.
 */
async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
export const RETENTION = Object.freeze([
    ['autofix_runs', 'started_at', 400, 'Auto-fix runs (migration 512): one row per daily run'],
    ['autofix_items', 'created_at', 400, 'Auto-fix items (migration 512): investigated error signatures, proposed fixes and the owner decision'],
]);

export const ITEM_STATUSES = Object.freeze(['proposed', 'approved', 'shipping', 'shipped', 'failed', 'skipped', 'expired', 'no_fix', 'needs_owner']);

/** The auto-fix tables under a prefix (tests may use a throwaway one). */
export function autofixDdl(prefix = '') {
    const t = (n) => `\`${prefix}autofix_${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('runs')} (
            id INT NOT NULL AUTO_INCREMENT,
            started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            finished_at DATETIME NULL DEFAULT NULL,
            days JSON NULL,
            candidates JSON NULL,
            status ENUM('running','done','failed') NOT NULL DEFAULT 'running',
            note VARCHAR(500) NULL,
            PRIMARY KEY (id)
        ) ${TAIL}`,
        `CREATE TABLE IF NOT EXISTS ${t('items')} (
            id INT NOT NULL AUTO_INCREMENT,
            run_id INT NOT NULL,
            created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
            day DATE NOT NULL,
            level ENUM('warn','error') NOT NULL,
            signature VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
            sample TEXT NULL,
            verdict ENUM('fix','no_fix','needs_owner') NULL,
            cause TEXT NULL,
            summary TEXT NULL,
            branch VARCHAR(64) NULL,
            sha CHAR(40) NULL,
            files JSON NULL,
            tests JSON NULL,
            status ENUM(${ITEM_STATUSES.map((s) => `'${s}'`).join(',')}) NOT NULL,
            decided_at DATETIME NULL DEFAULT NULL,
            result TEXT NULL,
            dm_channel_id VARCHAR(20) NULL,
            dm_message_id VARCHAR(20) NULL,
            PRIMARY KEY (id),
            KEY idx_signature (signature),
            KEY idx_status (status)
        ) ${TAIL}`,
    ];
}

export const AUTOFIX_TABLES = Object.freeze(['runs', 'items']);

export async function up(db) {
    for (const sql of autofixDdl('')) await db.query(sql);
    if (await hasTable(db, 'data_retention_policy')) {
        for (const [table, col, days, notes] of RETENTION) {
            await db.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), notes = VALUES(notes)`, [table, col, days, notes]);
        }
    }
}

export async function down(db) {
    if (await hasTable(db, 'data_retention_policy')) await db.query('DELETE FROM data_retention_policy WHERE table_name IN (?)', [RETENTION.map((r) => r[0])]);
    for (const n of [...AUTOFIX_TABLES].reverse()) await db.query(`DROP TABLE IF EXISTS \`autofix_${n}\``);
}

export default { up, down };
