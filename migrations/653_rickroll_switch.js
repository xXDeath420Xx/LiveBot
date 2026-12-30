/**
 * Migration 653: "Remove rickrolls" is a switch on the Link filter page (idea OPS-22). The filter (events/rickrollFilter.js) was
 * written into the code for one server.
 *
 * link_policy_config.rickroll_enabled: 1 on, 0 off, NULL nobody chose yet (off). The server that has the filter now keeps it: it is found
 * by the SHA-256 of its id, because the code is public and names no server. A choice made there later is kept when this runs again.
 */
const HAS_IT_NOW = 'ad9d562dfdd843d44b86abeecad329f7e04b5b85458f1561c83e5b4d83d4626e';

async function hasColumn(db) {
    const [rows] = await db.query(
        "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'link_policy_config' AND COLUMN_NAME = 'rickroll_enabled'");
    return rows.length > 0;
}

export async function up(db) {
    if (!await hasColumn(db)) await db.query('ALTER TABLE link_policy_config ADD COLUMN rickroll_enabled TINYINT(1) DEFAULT NULL');
    await db.query(
        `INSERT INTO link_policy_config (guild_id, enabled, rickroll_enabled)
         SELECT guild_id, 0, 1 FROM guilds WHERE SHA2(guild_id, 256) = ?
         ON DUPLICATE KEY UPDATE rickroll_enabled = COALESCE(link_policy_config.rickroll_enabled, 1)`, [HAS_IT_NOW]);
}

export async function down(db) {
    if (await hasColumn(db)) await db.query('ALTER TABLE link_policy_config DROP COLUMN rickroll_enabled');
}

export default { up, down };
