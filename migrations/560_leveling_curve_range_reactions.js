/**
 * Wave 560 — XP curve per server, a message XP range, and reaction XP.
 *
 * Servers moving from another leveling bot want the same level for the same XP and the same way of
 * earning it. New level_config columns (read by core/leveling-manager.js, saved by
 * core/leveling-settings.js from the Leveling page):
 *
 *   xp_curve                      VARCHAR(24)  'default' or 'arcane_linear' (core/xp-curve.js)
 *   xp_per_message_max            INT NULL     with it, a message earns a random amount from
 *                                              xp_per_message to this; NULL keeps xp_per_message
 *                                              plus a random 0 to 9
 *   reaction_xp_enabled           TINYINT(1)   members earn XP for reactions
 *   reaction_xp_min / _max        INT          random XP per reaction, in this range
 *   reaction_xp_cooldown_seconds  INT          per member, between reaction awards
 *   reaction_xp_awards            VARCHAR(10)  'giver', 'receiver' or 'both'
 *
 * Every default keeps today's behaviour. Owner request 2026-12-25.
 * Apply directly: import { up } and call up(pool).
 */
const COLUMNS = [
    ['xp_curve', "VARCHAR(24) NOT NULL DEFAULT 'default'"],
    ['xp_per_message_max', 'INT NULL DEFAULT NULL'],
    ['reaction_xp_enabled', 'TINYINT(1) NOT NULL DEFAULT 0'],
    ['reaction_xp_min', 'INT NOT NULL DEFAULT 25'],
    ['reaction_xp_max', 'INT NOT NULL DEFAULT 25'],
    ['reaction_xp_cooldown_seconds', 'INT NOT NULL DEFAULT 300'],
    ['reaction_xp_awards', "VARCHAR(10) NOT NULL DEFAULT 'both'"],
];

export async function up(pool) {
    const [have] = await pool.query(
        `SELECT COLUMN_NAME FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'level_config'`,
    );
    const existing = new Set(have.map((r) => r.COLUMN_NAME));
    for (const [name, def] of COLUMNS) {
        if (!existing.has(name)) await pool.query(`ALTER TABLE level_config ADD COLUMN ${name} ${def}`);
    }
}

export async function down(pool) {
    for (const [name] of COLUMNS) {
        await pool.query(`ALTER TABLE level_config DROP COLUMN IF EXISTS ${name}`);
    }
}
