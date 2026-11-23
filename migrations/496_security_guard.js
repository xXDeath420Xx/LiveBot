/**
 * Migration 496 (2026-11-22): anti-nuke additions (core/anti-nuke-manager.js), on the existing anti_nuke_config row.
 *
 *   max_webhook_creates   webhooks one actor may create within 5 minutes before anti-nuke acts (default 5)
 *   lockdown_on_trigger   also start the server lockdown (core/raid-lockdown.js, the server's lockdown settings) (off)
 *   notify_owner          DM the server owner the alert card (on)
 *   action_on_trigger     default for NEW rows becomes 'strip' (remove the actor's roles with dangerous permissions);
 *                         existing rows keep the action their server chose
 *
 * The other security-guard settings (leaked-secret scanner, high-risk change alerts, permission-drift DM opt-in) and
 * the daily permission-drift result need no schema: they are JSON in guild_feature_config (migration 197) under
 * security_guard and security_drift (core/security-guard-settings.js). No personal data.
 * Safe to re-run. Run: npm run migrate -- 496_security_guard.js
 */
export const COLUMNS = [
    ['max_webhook_creates', 'INT NOT NULL DEFAULT 5'],
    ['lockdown_on_trigger', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['notify_owner', 'TINYINT(1) NOT NULL DEFAULT 1'],
];

async function hasColumn(pool, table, column) {
    const [rows] = await pool.query(
        'SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?', [table, column]);
    return rows.length > 0;
}

export async function up(pool) {
    for (const [c, def] of COLUMNS) {
        if (!(await hasColumn(pool, 'anti_nuke_config', c))) await pool.query(`ALTER TABLE anti_nuke_config ADD COLUMN ${c} ${def}`);
    }
    await pool.query("ALTER TABLE anti_nuke_config ALTER COLUMN action_on_trigger SET DEFAULT 'strip'");
}

export async function down(pool) {
    for (const [c] of COLUMNS) {
        if (await hasColumn(pool, 'anti_nuke_config', c)) await pool.query(`ALTER TABLE anti_nuke_config DROP COLUMN ${c}`);
    }
    await pool.query("ALTER TABLE anti_nuke_config ALTER COLUMN action_on_trigger SET DEFAULT 'kick'");
}

export default { up, down, COLUMNS };
