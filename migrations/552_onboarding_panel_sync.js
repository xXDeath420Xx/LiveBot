/**
 * Migration 552: role panels shown as Discord Onboarding questions (core/onboarding-sync.js).
 * reaction_role_panels.onboarding_sync is the panel's switch; onboarding_panel_prompts records which onboarding
 * questions the bot made (so a sync never touches the server's own); onboarding_sync_state is the last result per
 * server, shown under the switch. No person data in any of them.
 */
export async function up(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM reaction_role_panels LIKE 'onboarding_sync'");
    if (!cols.length) await db.query('ALTER TABLE reaction_role_panels ADD COLUMN onboarding_sync TINYINT(1) NOT NULL DEFAULT 0');
    await db.query(`CREATE TABLE IF NOT EXISTS onboarding_panel_prompts (
        guild_id VARCHAR(20) NOT NULL,
        prompt_id VARCHAR(20) NOT NULL,
        panel_id INT NOT NULL,
        part TINYINT UNSIGNED NOT NULL DEFAULT 0,
        PRIMARY KEY (guild_id, prompt_id),
        KEY idx_panel (panel_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
    await db.query(`CREATE TABLE IF NOT EXISTS onboarding_sync_state (
        guild_id VARCHAR(20) NOT NULL PRIMARY KEY,
        synced_at DATETIME NOT NULL,
        ok TINYINT(1) NOT NULL DEFAULT 1,
        message VARCHAR(255) NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS onboarding_sync_state');
    await db.query('DROP TABLE IF EXISTS onboarding_panel_prompts');
    const [cols] = await db.query("SHOW COLUMNS FROM reaction_role_panels LIKE 'onboarding_sync'");
    if (cols.length) await db.query('ALTER TABLE reaction_role_panels DROP COLUMN onboarding_sync');
}

export default { up, down };
