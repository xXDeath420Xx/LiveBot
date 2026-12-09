/*
 * Migration 527 (2026-12-08, owner request): Twitch channel point redemptions are kept 365 days instead of 90.
 *
 * twitch_redemption_events (filled from the EventSub redemption topics) is what per-viewer redemption counts
 * ("how many times has this viewer redeemed this reward") are read from, so a year of history is kept.
 * Counts start when the channel connected: Twitch only returns old redemptions of rewards the same app created.
 * Enforced by jobs/retention-sweeper.js; shown on /privacy and /legal/data (dashboard/content/legal/data-inventory.js).
 * Migration 497 now writes the same value, so re-running it does not shorten this again.
 *
 * Safe to re-run. Run: npm run migrate -- 527_redemption_retention_365.js
 */
export const RETENTION_ROWS = Object.freeze([
    ['twitch_redemption_events', 'redeemed_at', 365, 'Twitch channel point redemptions: 365 days (527).'],
]);

export async function up(db) {
    for (const [table, column, days, notes] of RETENTION_ROWS) {
        await db.query(`INSERT INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)
                        ON DUPLICATE KEY UPDATE timestamp_column = VALUES(timestamp_column), retain_days = VALUES(retain_days), enabled = VALUES(enabled), notes = VALUES(notes)`,
        [table, column, days, notes]);
    }
}

export async function down(db) {
    await db.query('UPDATE data_retention_policy SET retain_days = 90, notes = ? WHERE table_name = ?',
        ['Twitch channel point redemptions: 90 days (497).', 'twitch_redemption_events']);
}

export default { up, down, RETENTION_ROWS };
