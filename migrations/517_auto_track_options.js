/**
 * Migration 517 — auto-track options (a server's takeover, part 3). Rules: core/auto-track-rules.js.
 *
 * guild_streamer_auto_track gains three per-mapping switches:
 *   grant_streamer_role TINYINT(1) NOT NULL DEFAULT 1  the first auto-track gives the member the server's role whose
 *                       name contains "Streamer" (events/presenceUpdate.js always did). 1 for every existing row, so
 *                       no server changes; a server whose "Streamer" role is a self-assign identity role sets 0.
 *   track_youtube       TINYINT(1) NOT NULL DEFAULT 0  also subscribe a member whose Discord streaming status points
 *                       at YouTube. 0 = Twitch only, as before.
 *   track_kick          TINYINT(1) NOT NULL DEFAULT 0  also subscribe members who linked a Kick channel (swept by
 *                       core/auto-track-platforms.js, Kick has no Discord status). 0 = as before.
 * Set from the dashboard's Streaming > Auto-track tab and /systems autotrack setup.
 *
 * Additive and idempotent (ADD COLUMN IF NOT EXISTS). Skipped where the table does not exist.
 */
async function hasTable(db) {
    const [t] = await db.query("SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'guild_streamer_auto_track'");
    return t.length > 0;
}

export async function up(db) {
    if (!(await hasTable(db))) return;
    await db.query('ALTER TABLE guild_streamer_auto_track ADD COLUMN IF NOT EXISTS grant_streamer_role TINYINT(1) NOT NULL DEFAULT 1');
    await db.query('ALTER TABLE guild_streamer_auto_track ADD COLUMN IF NOT EXISTS track_youtube TINYINT(1) NOT NULL DEFAULT 0');
    await db.query('ALTER TABLE guild_streamer_auto_track ADD COLUMN IF NOT EXISTS track_kick TINYINT(1) NOT NULL DEFAULT 0');
}

export async function down(db) {
    if (!(await hasTable(db))) return;
    await db.query('ALTER TABLE guild_streamer_auto_track DROP COLUMN IF EXISTS track_kick');
    await db.query('ALTER TABLE guild_streamer_auto_track DROP COLUMN IF EXISTS track_youtube');
    await db.query('ALTER TABLE guild_streamer_auto_track DROP COLUMN IF EXISTS grant_streamer_role');
}

export default { up, down };
