/**
 * Time members spent in voice, for the Server stats and Analytics pages. Read from the finished sessions (voice_activity), each on the
 * day it began, as /stats chart and export count them; activity_stats.voice_minutes was never filled in by anything.
 */
import pool from '../utils/db.js';

/** Minutes in the last `days` days (today included) and in the period just before it, cut as the Server stats page cuts its other numbers. */
export async function voiceMinutesOfPeriods(guildId, days) {
    const [[row]] = await pool.execute(
        `SELECT SUM(IF(joined_at >= CURDATE() - INTERVAL ? DAY, duration, 0)) AS now_seconds,
                SUM(IF(joined_at < CURDATE() - INTERVAL ? DAY, duration, 0)) AS before_seconds
           FROM voice_activity WHERE guild_id = ? AND joined_at >= CURDATE() - INTERVAL ? DAY`,
        [days, days, String(guildId), days * 2 + 1]);
    return { current: Math.round(Number(row?.now_seconds ?? 0) / 60), previous: Math.round(Number(row?.before_seconds ?? 0) / 60) };
}

/** 'YYYY-MM-DD' -> minutes, for the last `days` days; a day without any is not in it. */
export async function voiceMinutesByDay(guildId, days) {
    const [rows] = await pool.execute(
        `SELECT DATE_FORMAT(joined_at, '%Y-%m-%d') AS day, SUM(duration) AS seconds
           FROM voice_activity WHERE guild_id = ? AND joined_at >= CURDATE() - INTERVAL ? DAY GROUP BY DATE(joined_at)`,
        [String(guildId), days]);
    return new Map(rows.map((r) => [r.day, Math.round(Number(r.seconds) / 60)]));
}
