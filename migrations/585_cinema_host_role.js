/**
 * Wave 585 — one page for the film command.
 *
 * /movie and /watch had two dashboard pages: Cinema (cinema_config) and Watch party (guild_feature_config, feature 'jellyfin':
 * a second switch, a role that may start a film and a second default voice channel). Watch party is gone; its role is on the
 * Cinema page now, and what servers saved there moves with it:
 *
 *   cinema_config.host_role_id   VARCHAR(20) NULL: only members with this role (or Manage Server) may start a film
 *   its default voice channel    becomes the Cinema page's, when that one was empty
 *   its switch, when off         switches Cinema off: the command did not work there, and still does not
 *
 * The old rows stay where they are, marked moved_to_cinema, so a second run does not undo a later change on the Cinema page.
 *
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
async function hasColumn(pool) {
    const [have] = await pool.query(
        `SELECT 1 FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'cinema_config' AND COLUMN_NAME = 'host_role_id'`,
    );
    return have.length > 0;
}

const id = (v) => (/^\d{15,22}$/.test(String(v ?? '')) ? String(v) : null);
const isOff = (v) => v === false || v === 0 || v === '0' || v === 'false';

export async function up(pool) {
    if (!(await hasColumn(pool))) {
        await pool.query('ALTER TABLE cinema_config ADD COLUMN host_role_id VARCHAR(20) NULL AFTER control_role_id');
    }
    const [rows] = await pool.query("SELECT guild_id, config FROM guild_feature_config WHERE feature_key = 'jellyfin'");
    for (const row of rows) {
        let old;
        try { old = typeof row.config === 'string' ? JSON.parse(row.config) : row.config; } catch { old = null; }
        if (!old || old.moved_to_cinema) continue;
        await pool.query(
            `INSERT INTO cinema_config (guild_id, enabled, host_role_id, default_vc_id) VALUES (?, 0, ?, ?)
             ON DUPLICATE KEY UPDATE host_role_id = COALESCE(host_role_id, VALUES(host_role_id)), default_vc_id = COALESCE(default_vc_id, VALUES(default_vc_id))`,
            [row.guild_id, id(old.host_role_id), id(old.voice_channel_id)]);
        if (isOff(old.enabled)) await pool.query('UPDATE cinema_config SET enabled = 0 WHERE guild_id = ?', [row.guild_id]);
        await pool.query(
            "UPDATE guild_feature_config SET config = JSON_SET(config, '$.moved_to_cinema', 1) WHERE guild_id = ? AND feature_key = 'jellyfin'", [row.guild_id]);
    }
}

export async function down(pool) {
    if (await hasColumn(pool)) await pool.query('ALTER TABLE cinema_config DROP COLUMN host_role_id');
}

export default { up, down };
