/*
 * Migration 529 (2026-12-08, owner request): per-viewer channel point redemption counts.
 *
 *   twitch_redemption_events  + redeemer_user_id (VARCHAR 64) and redeemer_user_name (VARCHAR 100) next to the login, and
 *                               idx_redeemer_user, so a viewer who renames is still one person.
 *                               Old rows only have the login: they are filled from twitch_chatter_sightings on the same
 *                               channel, but only where that login belongs to exactly one Twitch id (a login seen with two
 *                               ids is never guessed). Rows still without an id are counted by login.
 *   tokes_global_command_config  the !redeems built-in (like migration 503's): OFF in every channel until switched on.
 *                               INSERT IGNORE keeps later edits.
 * No new data is collected beyond what the EventSub notification already carries. Rows keep their 365 day retention (527).
 *
 * Safe to re-run. Run: npm run migrate -- 529_redemption_redeemer_id.js
 */
async function hasTable(db, table) {
    const [rows] = await db.query('SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [table]);
    return rows.length > 0;
}

export const CHAT_COMMAND_ROW = Object.freeze(['redeems', '[]', 'utility', 'How many times you redeemed a channel point reward (Twitch)', 10]);

/** The two id columns and their index (table name is a parameter so tests can use a throwaway copy). */
export async function addRedeemerColumns(db, table = 'twitch_redemption_events') {
    await db.query(`ALTER TABLE \`${table}\`
        ADD COLUMN IF NOT EXISTS redeemer_user_id VARCHAR(64) NULL AFTER redeemer_user_login,
        ADD COLUMN IF NOT EXISTS redeemer_user_name VARCHAR(100) NULL AFTER redeemer_user_id,
        ADD INDEX IF NOT EXISTS idx_redeemer_user (redeemer_user_id)`);
}

/** Fill ids on old rows from the chatter sightings of the same channel. Returns how many rows were filled. */
export async function backfillRedeemerIds(db, { table = 'twitch_redemption_events', sightings = 'twitch_chatter_sightings' } = {}) {
    const [res] = await db.query(`UPDATE \`${table}\` e
        JOIN (SELECT broadcaster_id, chatter_user_login l, MIN(chatter_user_id) id, MIN(chatter_display_name) dn
                FROM \`${sightings}\` WHERE chatter_user_login IS NOT NULL
               GROUP BY broadcaster_id, chatter_user_login
              HAVING COUNT(DISTINCT chatter_user_id) = 1) s
          ON s.broadcaster_id = e.broadcaster_id AND s.l = e.redeemer_user_login
           SET e.redeemer_user_id = s.id, e.redeemer_user_name = s.dn
         WHERE e.redeemer_user_id IS NULL`);
    return res.affectedRows;
}

export async function up(db) {
    await addRedeemerColumns(db);
    if (await hasTable(db, 'twitch_chatter_sightings')) await backfillRedeemerIds(db);
    if (await hasTable(db, 'tokes_global_command_config')) {
        await db.query(`INSERT IGNORE INTO tokes_global_command_config
            (command_key, is_enabled, default_aliases, default_response, category, description, cooldown_default, mod_only, broadcaster_only)
            VALUES (?, 1, ?, NULL, ?, ?, ?, 0, 0)`, [...CHAT_COMMAND_ROW]);
    }
}

export async function down(db) {
    await db.query('ALTER TABLE twitch_redemption_events DROP INDEX IF EXISTS idx_redeemer_user, DROP COLUMN IF EXISTS redeemer_user_name, DROP COLUMN IF EXISTS redeemer_user_id');
    if (await hasTable(db, 'tokes_global_command_config')) {
        await db.query('DELETE FROM tokes_global_command_config WHERE command_key = ?', [CHAT_COMMAND_ROW[0]]);
    }
}

export default { up, down, CHAT_COMMAND_ROW, addRedeemerColumns, backfillRedeemerIds };
