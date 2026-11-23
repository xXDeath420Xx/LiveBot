/**
 * Migration 487 (2026-11-21): feed latency ledger, feed source health and push state (core/feeds).
 *
 *   feed_latency_ledger  one row per (platform, source post or broadcast, Discord channel): the source's publish
 *                        time, when we detected it, when Discord accepted our post (epoch ms), the three latencies,
 *                        how it was found (push / poll / fastlane), and status claimed | sent | skipped. It is also
 *                        the social feeds' dedupe guard: the unique key refuses a second post of the same thing in
 *                        the same channel. Kept 90 days.
 *   feed_source_health   one row per feed source (an X account, the Bluesky Jetstream socket, YouTube WebSub, the
 *                        Kick webhook / fast lane, a TikTok profile): last OK, last failure, failures in a row, down.
 *   feed_push_state      small key/value store: the Jetstream cursor, YouTube WebSub lease expiries.
 *
 * No personal data: source ids are public post ids, channel and guild ids are Discord ids.
 * Safe to re-run. Run: npm run migrate -- 487_feed_latency.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export const DDL = [
    `CREATE TABLE IF NOT EXISTS feed_latency_ledger (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
        platform VARCHAR(16) NOT NULL,
        kind VARCHAR(8) NOT NULL DEFAULT 'post',
        source_id VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
        channel_id VARCHAR(20) NOT NULL,
        guild_id VARCHAR(20) DEFAULT NULL,
        feed_id VARCHAR(32) DEFAULT NULL,
        content_hash CHAR(32) DEFAULT NULL,
        path VARCHAR(12) NOT NULL DEFAULT 'poll',
        status VARCHAR(8) NOT NULL DEFAULT 'claimed',
        note VARCHAR(120) DEFAULT NULL,
        message_id VARCHAR(20) DEFAULT NULL,
        published_ms BIGINT DEFAULT NULL,
        detected_ms BIGINT DEFAULT NULL,
        claimed_ms BIGINT DEFAULT NULL,
        sent_ms BIGINT DEFAULT NULL,
        detect_ms BIGINT UNSIGNED DEFAULT NULL,
        send_ms BIGINT UNSIGNED DEFAULT NULL,
        total_ms BIGINT UNSIGNED DEFAULT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id),
        UNIQUE KEY uq_post_channel (platform, source_id, channel_id),
        KEY idx_channel_hash (platform, channel_id, content_hash, sent_ms),
        KEY idx_created (created_at),
        KEY idx_platform_sent (platform, kind, sent_ms)
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS feed_source_health (
        source_key VARCHAR(191) NOT NULL,
        platform VARCHAR(16) NOT NULL,
        label VARCHAR(191) NOT NULL,
        last_ok_ms BIGINT DEFAULT NULL,
        last_fail_ms BIGINT DEFAULT NULL,
        consecutive_failures INT UNSIGNED NOT NULL DEFAULT 0,
        last_error VARCHAR(240) DEFAULT NULL,
        is_down TINYINT(1) NOT NULL DEFAULT 0,
        down_since_ms BIGINT DEFAULT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (source_key),
        KEY idx_updated (updated_at)
    ) ${TAIL}`,
    `CREATE TABLE IF NOT EXISTS feed_push_state (
        k VARCHAR(100) NOT NULL,
        v VARCHAR(500) DEFAULT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (k)
    ) ${TAIL}`,
];

const RETENTION = [
    ['feed_latency_ledger', 'created_at', 90, 'Feed latency + post dedupe ledger (migration 487): 90 days.'],
    ['feed_source_health', 'updated_at', 90, 'Feed sources not reported for 90 days (feed removed).'],
];

export async function up(pool) {
    for (const sql of DDL) await pool.query(sql);
    for (const [table, column, days, notes] of RETENTION) {
        await pool.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                          ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), enabled = VALUES(enabled), notes = VALUES(notes)`,
        [table, column, days, notes]);
    }
}

export async function down(pool) {
    for (const [table] of RETENTION) await pool.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]);
    await pool.query('DROP TABLE IF EXISTS feed_latency_ledger');
    await pool.query('DROP TABLE IF EXISTS feed_source_health');
    await pool.query('DROP TABLE IF EXISTS feed_push_state');
}
