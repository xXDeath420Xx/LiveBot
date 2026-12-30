/**
 * Wave 686 — Nine settings that nothing reads any more are removed (audit of 29 December 2026, MOD-53).
 *
 *   guilds.panic_mode_active                  the first panic switch; a lockdown is a row in lockdowns or raid_lockdowns now
 *   guilds.heat_decay_minutes                 the first heat system; AutoMod keeps its heat in automod_heat_config
 *   guilds.heat_action_thresholds             the same
 *   guilds.threat_intelligence_sharing        sharing before the global ban list; global_ban_config.auto_aggregate_opt_in decides it
 *   guild_settings.dm_disable_set_at          dates of the retired DM pause (migration 353; the raid lockdown keeps DMs off since 447)
 *   guild_settings.dm_disable_renewed_at      the same
 *   global_ban_config.log_actions             1 for every server, and nothing ever asked for it
 *   join_gate_config.verification_enabled     the second verification that never did anything; migration 328 copied it to verify_config
 *   join_gate_config.verification_channel_id  the same
 *
 * A backup of a server from before this still has them; restoring it leaves them out and says so (core/backup-settings.js).
 *
 * Re-runnable: only a column that is there is removed. down() puts them back as they were defined, without their values.
 * Apply directly: import { up } and call up(pool).
 */
const COLUMNS = {
    guilds: {
        panic_mode_active: 'TINYINT(1) NOT NULL DEFAULT 0', heat_decay_minutes: 'INT NULL DEFAULT 5',
        heat_action_thresholds: 'JSON NULL DEFAULT NULL', threat_intelligence_sharing: 'TINYINT(1) NULL DEFAULT 0',
    },
    guild_settings: { dm_disable_set_at: 'TIMESTAMP NULL DEFAULT NULL', dm_disable_renewed_at: 'TIMESTAMP NULL DEFAULT NULL' },
    global_ban_config: { log_actions: 'TINYINT(1) NULL DEFAULT 1' },
    join_gate_config: { verification_enabled: 'TINYINT(1) NOT NULL DEFAULT 0', verification_channel_id: 'VARCHAR(255) NULL DEFAULT NULL' },
};

/** The columns a table has now; none without the table. */
async function existing(pool, table) {
    const [rows] = await pool.query(
        'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return new Set(rows.map((r) => r.name));
}

export async function up(pool) {
    for (const [table, columns] of Object.entries(COLUMNS)) {
        const have = await existing(pool, table);
        const drop = Object.keys(columns).filter((name) => have.has(name)).map((name) => `DROP COLUMN ${name}`);
        if (drop.length) await pool.query(`ALTER TABLE ${table} ${drop.join(', ')}`);
    }
}

export async function down(pool) {
    for (const [table, columns] of Object.entries(COLUMNS)) {
        const have = await existing(pool, table);
        const add = Object.entries(columns).filter(([name]) => have.size && !have.has(name)).map(([name, type]) => `ADD COLUMN ${name} ${type}`);
        if (add.length) await pool.query(`ALTER TABLE ${table} ${add.join(', ')}`);
    }
}

export default { up, down };
