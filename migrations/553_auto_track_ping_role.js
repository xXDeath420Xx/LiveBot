/**
 * Migration 553: guild_streamer_auto_track.ping_role_id, the role an auto-track mapping pings when one of the
 * members it subscribed goes live (a role id, 'everyone', or NULL = no ping, as before). Read at announce time
 * (core/auto-track-ping.js), so it applies to every automatic subscription, old or new, that has no ping of its own.
 */
export async function up(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM guild_streamer_auto_track LIKE 'ping_role_id'");
    if (!cols.length) await db.query('ALTER TABLE guild_streamer_auto_track ADD COLUMN ping_role_id VARCHAR(20) NULL DEFAULT NULL');
}

export async function down(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM guild_streamer_auto_track LIKE 'ping_role_id'");
    if (cols.length) await db.query('ALTER TABLE guild_streamer_auto_track DROP COLUMN ping_role_id');
}

export default { up, down };
