/**
 * Migration 483 (stream bot wave 3, 2026-11-21): extra currencies besides the loyalty points (core/stream-bot/extras).
 *
 *   stream_bot_currency_balances   one row per viewer record and currency key: the balance (a free channel tally with no
 *                                  money value; Twitch and Kick viewers only). The currencies themselves (name, command,
 *                                  earning) are profile settings (key `extras`).
 *
 * Hangs off stream_bot_profiles and stream_bot_viewers with ON DELETE CASCADE, so a streamer's profile delete and a viewer's
 * /privacy delete take the rows with them (core/stream-bot/extras/privacy.js also deletes and exports them by account).
 * Balances are kept while the viewer record exists, like the points; no retention row.
 *
 * Safe to re-run: CREATE TABLE IF NOT EXISTS. `currencyDdl(prefix)` builds the same table under a test prefix.
 * Run: npm run migrate -- 483_stream_bot_currencies.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export function currencyDdl(prefix = 'stream_bot_') {
    const t = (n) => `\`${prefix}${n}\``;
    return [
        `CREATE TABLE IF NOT EXISTS ${t('currency_balances')} (
            profile_id BIGINT UNSIGNED NOT NULL,
            viewer_id BIGINT UNSIGNED NOT NULL,
            currency VARCHAR(20) NOT NULL,
            balance BIGINT UNSIGNED NOT NULL DEFAULT 0,
            updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (profile_id, viewer_id, currency),
            KEY idx_top (profile_id, currency, balance),
            KEY idx_viewer (viewer_id),
            CONSTRAINT ${prefix}fk_curbal_profile FOREIGN KEY (profile_id) REFERENCES ${t('profiles')} (id) ON DELETE CASCADE,
            CONSTRAINT ${prefix}fk_curbal_viewer FOREIGN KEY (viewer_id) REFERENCES ${t('viewers')} (id) ON DELETE CASCADE
        ) ${TAIL}`,
    ];
}

export async function up(db) {
    for (const sql of currencyDdl('stream_bot_')) await db.query(sql);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS `stream_bot_currency_balances`');
}

export default { up, down, currencyDdl };
