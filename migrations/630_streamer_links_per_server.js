/**
 * Wave 630: which member a streamer is, per server (core/streamer-links.js).
 *
 * streamers.discord_user_id was one link for all servers, so somebody who claimed a channel in one server was that streamer in every
 * other one too.
 *
 *   subscriptions.linked_user_id     the member this streamer is in this server
 *   subscriptions.link_source        how that is known: staff, claim, seen, name, old
 *   streamers.discord_link_source    'signin' when the person signed in to the account themselves (counts everywhere), 'old' when the
 *                                    link was copied to the servers, NULL until then
 *
 * The links themselves are copied by the bot when it starts (adoptOldLinks), so links made between this migration and the restart are
 * copied too. Re-runnable. Apply directly: import { up } and call up(pool).
 */
const COLUMNS = [
    ['subscriptions', 'linked_user_id', 'VARCHAR(20) NULL DEFAULT NULL'],
    ['subscriptions', 'link_source', 'VARCHAR(12) NULL DEFAULT NULL'],
    ['streamers', 'discord_link_source', 'VARCHAR(12) NULL DEFAULT NULL'],
];

export async function up(pool) {
    for (const [table, column, type] of COLUMNS) {
        const [cols] = await pool.query(`SHOW COLUMNS FROM ${table} LIKE '${column}'`);
        if (!cols.length) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
}

export async function down(pool) {
    for (const [table, column] of COLUMNS) {
        const [cols] = await pool.query(`SHOW COLUMNS FROM ${table} LIKE '${column}'`);
        if (cols.length) await pool.query(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    }
}

export default { up, down };
