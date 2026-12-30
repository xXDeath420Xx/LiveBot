/*
 * Migration 640 (2026-12-29): Discord's notices about new installs are kept 90 days instead of for ever.
 *
 * discord_webhook_events holds each notice exactly as Discord sent it (dashboard/routes/webhooks/discord-events.js), so with the
 * username and avatar of whoever added the app. It is only there to look into faults. Who installed what is kept apart from it,
 * as ids, in discord_app_installs. Enforced by jobs/retention-sweeper.js; shown on /legal/data (data-inventory.js).
 *
 * Safe to re-run: a number somebody changed on purpose stays. Run: npm run migrate -- 640_app_install_notices_retention.js
 */
export const RETENTION_ROWS = Object.freeze([
    ['discord_webhook_events', 'received_at', 90, 'Discord\'s install notices as sent (username, avatar): 90 days (640).'],
]);

export async function up(db) {
    for (const row of RETENTION_ROWS) {
        await db.query('INSERT IGNORE INTO data_retention_policy (table_name, timestamp_column, retain_days, enabled, notes) VALUES (?, ?, ?, 1, ?)', row);
    }
}

export async function down(db) {
    for (const [table] of RETENTION_ROWS) await db.query('DELETE FROM data_retention_policy WHERE table_name = ?', [table]);
}

export default { up, down, RETENTION_ROWS };
