/**
 * Wave 632: one switch for TikTok video posts, subscriptions.tiktok_vod_notifications (jobs/tiktok-video-checker.js reads it).
 *
 * The streamer's edit window and the command that edits a streamer wrote subscriptions.notify_videos, which nothing reads, so whoever switched
 * the videos on there got none. They get them from now on: feed_posted_from keeps everything out that is up already.
 *
 * notify_videos is emptied for them, so a second run does not switch on what a server has switched off since. The column stays.
 * Re-runnable. Apply directly: import { up } and call up(pool).
 */
export async function up(pool) {
    await pool.query(
        `UPDATE subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
            SET sub.tiktok_vod_notifications = 1, sub.feed_posted_from = COALESCE(sub.feed_posted_from, NOW())
          WHERE s.platform = 'tiktok' AND sub.notify_videos = 1 AND COALESCE(sub.tiktok_vod_notifications, 0) = 0`);
    await pool.query(
        `UPDATE subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
            SET sub.notify_videos = 0
          WHERE s.platform = 'tiktok' AND sub.notify_videos = 1`);
}

export async function down() { /* the switches stay as they are */ }

export default { up, down };
