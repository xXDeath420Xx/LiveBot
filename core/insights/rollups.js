/*
 * The SQL side of the insight rollups (migration 495). Every function takes the pool (tests pass their own) and is
 * idempotent: a day is written with INSERT ... SELECT ... ON DUPLICATE KEY UPDATE, so running it again gives the same
 * numbers. jobs/metrics-rollup.js decides which days to run; the pages read only the rollup tables.
 *
 *   rollupActivityHour(day)   message_logs  -> guild_activity_hourly    (members' messages per UTC hour)
 *   rollupChannelDay(day)     message_stats -> guild_channel_daily      (messages per channel per day)
 *   rollupWriteVolume(day)    message_logs + message_revisions -> guild_write_volume_daily
 *   rollupMemberFlow()        member_join_history + audit_logs -> guild_member_flow_daily + guild_retention_weekly
 *
 * `day` is 'YYYY-MM-DD' in UTC (the pool runs at +00:00).
 */
import { memberFlow, DAY_MS } from './insights-logic.js';

/** Text bytes of a message_logs row: what the row stores beyond its fixed columns. */
const LOG_BYTES = `COALESCE(LENGTH(content), 0) + COALESCE(LENGTH(embeds_json), 0) + COALESCE(LENGTH(attachment_urls), 0)
    + COALESCE(LENGTH(author_tag), 0) + COALESCE(LENGTH(deleted_by_tag), 0) + COALESCE(LENGTH(delete_reason), 0)`;
const REV_BYTES = `COALESCE(LENGTH(content), 0) + COALESCE(LENGTH(embeds_json), 0) + COALESCE(LENGTH(attachment_urls), 0)
    + COALESCE(LENGTH(editor_tag), 0)`;

export async function rollupActivityHour(db, day) {
    const [res] = await db.query(
        `INSERT INTO guild_activity_hourly (guild_id, hour_utc, messages)
         SELECT LEFT(guild_id, 20), DATE_FORMAT(\`timestamp\`, '%Y-%m-%d %H:00:00'), COUNT(*)
           FROM message_logs
          WHERE \`timestamp\` >= ? AND \`timestamp\` < ? + INTERVAL 1 DAY AND is_bot = 0 AND webhook_id IS NULL
          GROUP BY 1, 2
         ON DUPLICATE KEY UPDATE messages = VALUES(messages)`, [day, day]);
    return res?.affectedRows ?? 0;
}

export async function rollupChannelDay(db, day) {
    const [res] = await db.query(
        `INSERT INTO guild_channel_daily (guild_id, day, channel_id, messages)
         SELECT guild_id, stat_date, channel_id, SUM(message_count)
           FROM message_stats WHERE stat_date = ?
          GROUP BY guild_id, stat_date, channel_id
         ON DUPLICATE KEY UPDATE messages = VALUES(messages)`, [day]);
    return res?.affectedRows ?? 0;
}

export async function rollupWriteVolume(db, day) {
    const [a] = await db.query(
        `INSERT INTO guild_write_volume_daily (day, guild_id, log_rows, log_bytes)
         SELECT ?, LEFT(guild_id, 20), COUNT(*), SUM(${LOG_BYTES})
           FROM message_logs WHERE \`timestamp\` >= ? AND \`timestamp\` < ? + INTERVAL 1 DAY
          GROUP BY 2
         ON DUPLICATE KEY UPDATE log_rows = VALUES(log_rows), log_bytes = VALUES(log_bytes)`, [day, day, day]);
    let b = { affectedRows: 0 };
    try {
        [b] = await db.query(
            `INSERT INTO guild_write_volume_daily (day, guild_id, revision_rows, revision_bytes)
             SELECT ?, guild_id, COUNT(*), SUM(${REV_BYTES})
               FROM message_revisions WHERE captured_at >= ? AND captured_at < ? + INTERVAL 1 DAY
              GROUP BY 2
             ON DUPLICATE KEY UPDATE revision_rows = VALUES(revision_rows), revision_bytes = VALUES(revision_bytes)`, [day, day, day]);
    } catch (err) {
        if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;   // before migration 491
    }
    return (a?.affectedRows ?? 0) + (b?.affectedRows ?? 0);
}

/** Leaves are these audit-log rows (a kick or a ban removes the member too). */
export const LEAVE_EVENTS = ['GUILD_MEMBER_LEAVE', 'GUILD_MEMBER_KICK', 'GUILD_BAN_ADD'];

/**
 * Rebuilds the last `days` of joins/leaves per day and the retention cohorts of the last `weeks` weeks, for every
 * server, from the join and leave events (leaves read 30 days further, so a cohort's 30-day horizon is covered).
 * Returns { dailyRows, weeklyRows, joins, leaves }.
 */
export async function rollupMemberFlow(db, { now = Date.now(), days = 200, weeks = 26 } = {}) {
    const since = new Date(now - Math.max(days, weeks * 7 + 7) * DAY_MS);
    const [mjh] = await db.query(
        'SELECT guild_id, user_id, joined_at AS at FROM member_join_history WHERE joined_at >= ? AND COALESCE(was_bot_user, 0) = 0', [since]);
    const [auditJoins] = await db.query(
        "SELECT guild_id, user_id, `timestamp` AS at FROM audit_logs WHERE event_type = 'GUILD_MEMBER_JOIN' AND `timestamp` >= ? AND user_id IS NOT NULL", [since]);
    const [leaves] = await db.query(
        `SELECT guild_id, COALESCE(target_id, user_id) AS user_id, \`timestamp\` AS at FROM audit_logs
          WHERE event_type IN (?) AND \`timestamp\` >= ? AND COALESCE(target_id, user_id) IS NOT NULL`, [LEAVE_EVENTS, since]);
    const { daily, weekly } = memberFlow([...mjh, ...auditJoins], leaves, { now });

    const dayFloor = new Date(now - (days - 1) * DAY_MS).toISOString().slice(0, 10);
    const weekFloor = new Date(now - (weeks * 7 + 7) * DAY_MS).toISOString().slice(0, 10);
    const dailyRows = [];
    for (const [g, m] of daily) for (const [d, v] of m) if (d >= dayFloor) dailyRows.push([g.slice(0, 20), d, v.joins, v.leaves]);
    const weeklyRows = [];
    for (const [g, m] of weekly) for (const [w, c] of m) if (w >= weekFloor) weeklyRows.push([g.slice(0, 20), w, c.joined, c.stayed_7d, c.known_7d, c.stayed_30d, c.known_30d]);

    // Replace the window: days in it that no longer have any event (an audit row swept) must not keep old numbers.
    await db.query('DELETE FROM guild_member_flow_daily WHERE day >= ?', [dayFloor]);
    for (let i = 0; i < dailyRows.length; i += 500) {
        await db.query('INSERT INTO guild_member_flow_daily (guild_id, day, joins, leaves) VALUES ? ON DUPLICATE KEY UPDATE joins = VALUES(joins), leaves = VALUES(leaves)', [dailyRows.slice(i, i + 500)]);
    }
    await db.query('DELETE FROM guild_retention_weekly WHERE week_start >= ?', [weekFloor]);
    for (let i = 0; i < weeklyRows.length; i += 500) {
        await db.query(`INSERT INTO guild_retention_weekly (guild_id, week_start, joined, stayed_7d, known_7d, stayed_30d, known_30d) VALUES ?
                        ON DUPLICATE KEY UPDATE joined = VALUES(joined), stayed_7d = VALUES(stayed_7d), known_7d = VALUES(known_7d),
                                                stayed_30d = VALUES(stayed_30d), known_30d = VALUES(known_30d)`, [weeklyRows.slice(i, i + 500)]);
    }
    return { dailyRows: dailyRows.length, weeklyRows: weeklyRows.length, joins: mjh.length + auditJoins.length, leaves: leaves.length };
}

export async function getState(db, name) {
    const [[row]] = await db.query("SELECT DATE_FORMAT(done_through, '%Y-%m-%d') AS d FROM metrics_rollup_state WHERE name = ?", [name]);
    return row?.d || null;
}
export async function setState(db, name, day, note = null) {
    await db.query(
        `INSERT INTO metrics_rollup_state (name, done_through, last_run_at, last_note) VALUES (?, ?, NOW(), ?)
         ON DUPLICATE KEY UPDATE done_through = VALUES(done_through), last_run_at = NOW(), last_note = VALUES(last_note)`,
        [name, day, note ? String(note).slice(0, 200) : null]);
}

/** Days to roll: from the day after done_through (or `backfillDays` ago on a first run) to yesterday, UTC. */
export function daysToRun(doneThrough, { now = Date.now(), backfillDays = 90 } = {}) {
    const today = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    const first = Math.max(today - backfillDays * DAY_MS, doneThrough ? Date.parse(`${doneThrough}T00:00:00Z`) + DAY_MS : -Infinity);
    const out = [];
    for (let t = first; t < today; t += DAY_MS) out.push(new Date(t).toISOString().slice(0, 10));
    return out;
}
