/**
 * Migration 545 (H-878): emoji_hunt_guesses, the members' hunt-emoji reactions added during a hunt on
 * messages that were not hiding spots. When the hunt ends they are removed one member at a time
 * (core/emoji-hunt-manager.js clearHuntReactions), so reactions that were there before the hunt stay.
 * hunt_id + hunt_count name one run: emoji_hunts keeps one row per server and counts its runs.
 */
export async function up(db) {
    await db.query(`CREATE TABLE IF NOT EXISTS emoji_hunt_guesses (
        hunt_id INT NOT NULL,
        hunt_count INT NOT NULL,
        channel_id VARCHAR(20) NOT NULL,
        message_id VARCHAR(20) NOT NULL,
        user_id VARCHAR(20) NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (hunt_id, hunt_count, message_id, user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
}

export async function down(db) {
    await db.query('DROP TABLE IF EXISTS emoji_hunt_guesses');
}

export default { up, down };
