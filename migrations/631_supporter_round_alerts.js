/**
 * Wave 631: which alert a month of top supporters made (core/community-support-manager.js).
 *
 * When a supporter's month was over, the bot removed every alert of that streamer in the server, also one staff had set up, and did so
 * again at every start, for everybody who had ever been a top supporter. Now it ends the one alert the round made itself, once.
 *
 *   community_support_shoutouts.made_subscription_id   the alert the round made; empty when there was one already, and when it has ended
 *
 * For the round that is running, the alerts it made are the ones written in the same minute as the round. Rounds that are over get
 * nothing: their alerts are long gone, and what is there now was added by staff. Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    const [cols] = await pool.query("SHOW COLUMNS FROM community_support_shoutouts LIKE 'made_subscription_id'");
    if (!cols.length) await pool.query('ALTER TABLE community_support_shoutouts ADD COLUMN made_subscription_id BIGINT NULL DEFAULT NULL');
    await pool.query(
        `UPDATE community_support_shoutouts cs
           JOIN subscriptions sub ON sub.guild_id = cs.guild_id AND sub.streamer_id = cs.streamer_id
            SET cs.made_subscription_id = sub.subscription_id
          WHERE cs.made_subscription_id IS NULL AND cs.active_until >= CURDATE() AND sub.tracking_origin = 'external' AND sub.team_subscription_id IS NULL
            AND ABS(TIMESTAMPDIFF(SECOND, cs.created_at, sub.created_at)) < 60`);
}

export async function down(pool) {
    const [cols] = await pool.query("SHOW COLUMNS FROM community_support_shoutouts LIKE 'made_subscription_id'");
    if (cols.length) await pool.query('ALTER TABLE community_support_shoutouts DROP COLUMN made_subscription_id');
}

export default { up, down };
