/**
 * Migration 546: guilds.presence_live_role_id, the server's "Streaming role". Any member whose Discord status
 * shows Streaming holds it, and loses it when the status ends (core/presence-live-role.js). Nothing is posted;
 * it is the role-only half of a live alert, for servers that announce through their own list of streamers.
 */
export async function up(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM guilds LIKE 'presence_live_role_id'");
    if (!cols.length) await db.query('ALTER TABLE guilds ADD COLUMN presence_live_role_id VARCHAR(20) NULL DEFAULT NULL');
}

export async function down(db) {
    const [cols] = await db.query("SHOW COLUMNS FROM guilds LIKE 'presence_live_role_id'");
    if (cols.length) await db.query('ALTER TABLE guilds DROP COLUMN presence_live_role_id');
}

export default { up, down };
