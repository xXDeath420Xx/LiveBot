/**
 * Migration 497 (2026-11-22, privacy audit fixes): make the privacy page's retention promises true.
 *
 *   member_activity_totals  per member and server: all-time messages / characters / words and voice seconds / sessions
 *                           rolled up by jobs/retention-sweeper.js (ROLLUPS) before message_stats rows (180 days) and
 *                           voice_activity rows (365 days) are deleted, so stat roles, /stats and voice totals stay
 *                           all-time. /privacy delete removes it (core/privacy-map.js); so does the departure purge.
 *   guilds.data_purged_at   when core/departed-guild-data-purge.js removed a departed server's data (30 days after
 *                           the last of our bots left).
 *   data_retention_policy   rows for the activity statistics, the Tokes login log (IP / user agent), the spam and
 *                           safety tables, the Twitch analytics viewer tables and a few others that had no limit.
 *   e-mail addresses        nothing uses them and the scope is no longer requested (dashboard/routes/auth-twitch.js,
 *                           auth-tokes-bot.js): schedule_users.twitch_email and tokes_users.email are cleared. Privacy
 *                           deletion, so no backup is made; the counts are logged.
 *
 * Safe to re-run. Run: npm run migrate -- 497_privacy_retention.js
 */
const TAIL = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export const DDL = [
    `CREATE TABLE IF NOT EXISTS member_activity_totals (
        guild_id VARCHAR(20) NOT NULL,
        user_id VARCHAR(20) NOT NULL,
        messages BIGINT UNSIGNED NOT NULL DEFAULT 0,
        characters BIGINT UNSIGNED NOT NULL DEFAULT 0,
        words BIGINT UNSIGNED NOT NULL DEFAULT 0,
        voice_seconds BIGINT UNSIGNED NOT NULL DEFAULT 0,
        voice_sessions INT UNSIGNED NOT NULL DEFAULT 0,
        rolled_messages_through DATE DEFAULT NULL,
        rolled_voice_through DATETIME DEFAULT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (guild_id, user_id),
        KEY idx_user (user_id)
    ) ${TAIL}`,
];

/** [table, timestamp column, days, notes] */
export const RETENTION = [
    ['message_stats', 'stat_date', 180, 'Activity statistics, 180 days (privacy page); rolled up into member_activity_totals first (497).'],
    ['voice_activity', 'joined_at', 365, 'Voice sessions, 365 days: activity audits look back a year; rolled up into member_activity_totals first (497).'],
    ['member_activity', 'updated_at', 365, 'Last message / voice time per member; a row untouched for 365 days goes (497).'],
    ['tokes_session_logs', 'created_at', 30, 'Tokes dashboard login log (IP, user agent): 30 days (497).'],
    ['spam_profiles', 'updated_at', 365, 'Spam reputation per member: 365 days after the last change (497).'],
    ['cross_channel_spam', 'last_seen', 365, 'Cross-channel spam clusters: 365 days (497).'],
    ['selfbot_detections', 'detected_at', 365, 'Self-bot detections: 365 days (497).'],
    ['phishing_detections', 'created_at', 365, 'Phishing detections: 365 days (497).'],
    ['link_policy_decisions', 'created_at', 90, 'Link policy decisions (hold message text): 90 days (497).'],
    ['commission_spam_decisions', 'created_at', 365, 'Commission spam decisions: 365 days (497).'],
    ['join_gate_events', 'created_at', 365, 'Join gate events: 365 days (497).'],
    ['join_gate_applications', 'submitted_at', 365, 'Join gate applications: 365 days (497).'],
    ['guild_join_requests', 'posted_at', 365, 'Membership-screening answers: 365 days (497).'],
    ['blocked_image_hits', 'created_at', 365, 'Blocked image matches: 365 days (497).'],
    ['name_filter_reviews', 'found_at', 365, 'Name filter reviews: 365 days (497).'],
    ['dnd_session_messages', 'created_at', 365, 'D&D session chat log: 365 days (497).'],
    ['community_support_entries', 'created_at', 400, 'Community support points per member: 400 days (497).'],
    ['network_member_activity', 'last_seen_at', 400, 'Cross-server member safety record: 400 days after last seen (497).'],
    ['vault_audit', 'created_at', 90, 'File vault audit (IP, user agent): 90 days (497).'],
    ['kbd_link_offenses', 'last_offense_at', 365, 'KumaBot Defender link offences: 365 days after the last one (497).'],
    // Twitch analytics: viewer-level events 90 days, moderation-related 180, channel history 365 (privacy page).
    // Channel point redemptions were 90 days here; migration 527 (owner, 2026-12-08) keeps them 365 days so per-viewer
    // redemption counts cover a year. The row below says 365 so re-running 497 does not shorten it again.
    ['twitch_ai_mod_queue', 'created_at', 90, 'Twitch AI-mod review queue (message text): 90 days (497).'],
    ['twitch_chat_notifications', 'occurred_at', 90, 'Twitch chat notifications (message text): 90 days (497).'],
    ['twitch_chatter_sightings', 'last_seen_at', 90, 'Twitch chatter sightings: 90 days after last seen (497).'],
    ['twitch_redemption_events', 'redeemed_at', 365, 'Twitch channel point redemptions: 365 days (527).'],
    ['twitch_shoutout_events', 'occurred_at', 90, 'Twitch shoutouts: 90 days (497).'],
    ['twitch_follower_changes', 'observed_at', 90, 'Twitch follow / unfollow changes: 90 days (497).'],
    ['twitch_sub_endings', 'occurred_at', 90, 'Twitch subscription endings: 90 days (497).'],
    ['twitch_resub_messages', 'occurred_at', 90, 'Twitch resub messages: 90 days (497).'],
    ['twitch_vip_mod_changes', 'occurred_at', 180, 'Twitch VIP / moderator changes: 180 days (497).'],
    ['twitch_shield_mode_events', 'occurred_at', 180, 'Twitch shield mode events: 180 days (497).'],
    ['twitch_unban_events', 'occurred_at', 180, 'Twitch unbans: 180 days (497).'],
    ['twitch_unban_requests', 'occurred_at', 180, 'Twitch unban requests: 180 days (497).'],
    ['twitch_suspicious_users', 'occurred_at', 180, 'Twitch suspicious-user events: 180 days (497).'],
    ['twitch_guest_star_sessions', 'occurred_at', 180, 'Twitch Guest Star sessions: 180 days (497).'],
    ['twitch_ad_breaks', 'started_at', 365, 'Twitch ad breaks: 365 days (497).'],
    ['twitch_stream_sessions', 'started_at', 365, 'Twitch stream sessions: 365 days (497).'],
    ['twitch_category_history', 'changed_at', 365, 'Twitch title / category history: 365 days (497).'],
];

async function exists(pool, table, column = null) {
    const [rows] = column
        ? await pool.query('SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column])
        : await pool.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

export async function up(pool) {
    for (const sql of DDL) await pool.query(sql);
    if (await exists(pool, 'guilds') && !(await exists(pool, 'guilds', 'data_purged_at'))) {
        await pool.query('ALTER TABLE guilds ADD COLUMN data_purged_at DATETIME NULL DEFAULT NULL, ALGORITHM=INSTANT');
    }
    for (const [table, column, days, notes] of RETENTION) {
        if (!(await exists(pool, table, column))) { console.log(`497: ${table}.${column} not in this database, no retention row`); continue; }
        await pool.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                          ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), enabled = VALUES(enabled), notes = VALUES(notes)`,
        [table, column, days, notes]);
    }
    // Privacy minimisation: the addresses are not used and no longer collected (counts only, no backup).
    if (await exists(pool, 'schedule_users', 'twitch_email')) {
        const [r] = await pool.query("UPDATE schedule_users SET twitch_email = NULL WHERE twitch_email IS NOT NULL");
        console.log(`497: schedule_users.twitch_email cleared on ${r.affectedRows} row(s)`);
    }
    if (await exists(pool, 'tokes_users', 'email')) {
        const [r] = await pool.query("UPDATE tokes_users SET email = NULL WHERE email IS NOT NULL");
        console.log(`497: tokes_users.email cleared on ${r.affectedRows} row(s)`);
    }
}

export async function down(pool) {
    for (const [table] of RETENTION) await pool.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]);
    // member_activity_totals holds totals the sweep rolled up from deleted rows: dropping it loses them, so it stays.
}
