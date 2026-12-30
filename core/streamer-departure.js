/*
 * Departure tracking for streamer subscriptions.
 *
 * Entry points:
 *
 *   markDeparted()          a member left / was kicked / was banned  -> pause their subscriptions here
 *   markReturned()          a member joined                          -> un-pause the ones WE paused
 *   isSnowflake()           guard for anything writing discord_user_id
 *   removeSubscription()    staff took a streamer off the list       -> kept DELETE_AFTER_DAYS, "Recently removed"
 *   restartSubscriptions()  staff want them announced again          -> restore, "Start again", adding them again
 *   pauseState()            why a row on the list is not announced, for the Streaming page
 *
 * The delete side lives in jobs/streamer-departure-sweeper.js, on a 30-day clock.
 *
 * SCOPE, deliberately narrow
 *
 * This only ever touches subscriptions in the guild the member left, and only ones that server links
 * to them (core/streamer-links.js). A streamer with no linked Discord account cannot be matched
 * to a member and is never touched — 365 of the network's 958 subscriptions are in that state, and
 * silence is the correct behaviour for them, not a guess.
 *
 * `permanent = 1` is honoured throughout. It already means "the owner said never auto-remove this"
 * to the Community Support rotation, and a departure is a weaker signal than that flag, not a
 * stronger one.
 *
 * WHY THE PAUSE IS IMMEDIATE AND THE DELETE IS NOT
 *
 * There is no grace window on pausing. A pause is free to undo and instantly correct: the moment
 * somebody is out of the server, announcing them in it is wrong, and if they walk back in a minute
 * later markReturned() restores the row untouched. Putting a grace window here would only mean
 * announcing an ex-member for the length of the window. The 30 days before deletion is where the
 * caution belongs, because deletion is the part that cannot be taken back.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { linkedUserSql, notClaimedSql } from './streamer-links.js';
import { pausedPlatformText } from './paused-platforms.js';

/** How long somebody stays gone before their paused subscription is actually deleted. */
export const DELETE_AFTER_DAYS = 30;

/**
 * Discord snowflakes are numeric strings, currently 17-19 digits.
 *
 * Checked as "17+ digits, nothing else" rather than a fixed length: ids get longer over time, and a
 * validator that hard-codes today's width would start rejecting real accounts later. The failure
 * this guards against is a USERNAME landing in the column (the literal 'riverstone242' did), which
 * this catches whatever the id length happens to be.
 */
export function isSnowflake(value) {
  return typeof value === 'string' && /^[0-9]{17,}$/.test(value);
}

/**
 * Pause every subscription in `guildId` belonging to `userId`, and stamp when and why.
 *
 * Idempotent by `departed_at IS NULL`. A ban raises BOTH guildMemberRemove and guildBanAdd, so this
 * gets called twice for the same person within milliseconds; the second call updates nothing rather
 * than overwriting a 'leave'/'kick' reason and, more importantly, rather than resetting the 30-day
 * clock. The one exception is a reason upgrade to 'ban', below.
 *
 * Returns the number of subscriptions paused.
 */
export async function markDeparted(guildId, userId, reason = 'leave') {
  if (!guildId || !isSnowflake(String(userId))) return 0;

  const linked = await linkedUserSql();
  const [res] = await pool.execute(
    `UPDATE subscriptions sub
       JOIN streamers s ON s.streamer_id = sub.streamer_id
        SET sub.paused = 1,
            sub.departed_at = NOW(),
            sub.departed_reason = ?
      WHERE sub.guild_id = ?
        AND ${linked} = ?${await notClaimedSql()}
        AND sub.permanent = 0
        -- An 'external' subscription is tracked because the server chose to promote that
        -- streamer, not because they are a member. A partner who is ALSO in the server and
        -- then leaves must keep being announced; their membership was never the reason.
        AND sub.tracking_origin <> 'external'
        AND sub.departed_at IS NULL`,
    [reason, String(guildId), String(userId)]);

  /*
   * A ban that follows a leave should read as a ban.
   *
   * guildMemberRemove fires first when someone is banned, so the row is already stamped 'leave' by
   * the time guildBanAdd arrives and the idempotency guard above skips it. That would leave the
   * record saying the wrong thing about why they are gone, which matters to whoever reads the
   * departed list later. The clock is deliberately NOT reset here — only the label changes.
   */
  if (reason === 'ban') {
    await pool.execute(
      `UPDATE subscriptions sub
         JOIN streamers s ON s.streamer_id = sub.streamer_id
          SET sub.departed_reason = 'ban'
        WHERE sub.guild_id = ?
          AND ${linked} = ?
          AND sub.departed_at IS NOT NULL
          AND sub.departed_reason NOT IN ('ban', 'manual')`,
      [String(guildId), String(userId)]).catch(() => {});
  }

  if (res.affectedRows > 0) {
    logger.info(`[StreamerDeparture] paused ${res.affectedRows} subscription(s) in ${guildId} for departed member ${userId} (${reason})`);
  }
  return res.affectedRows;
}

/**
 * Undo a departure pause when the member comes back.
 *
 * Gated on `departed_at IS NOT NULL` so it only clears pauses this feature created. A subscription
 * paused by the monthly leveling reset for being under level 3 must stay paused through a rejoin —
 * un-pausing it here would hand someone a way to bypass the level gate by leaving and returning.
 *
 * What staff removed ('manual') is theirs to put back. The daily sweep calls this for every member who is in the
 * server, so without that exception a removal lasted until 04:40.
 */
export async function markReturned(guildId, userId) {
  if (!guildId || !isSnowflake(String(userId))) return 0;

  const [res] = await pool.execute(
    `UPDATE subscriptions sub
       JOIN streamers s ON s.streamer_id = sub.streamer_id
        SET sub.paused = 0,
            sub.departed_at = NULL,
            sub.departed_reason = NULL
      WHERE sub.guild_id = ?
        AND ${await linkedUserSql()} = ?
        AND sub.departed_at IS NOT NULL
        AND (sub.departed_reason IS NULL OR sub.departed_reason <> 'manual')`,
    [String(guildId), String(userId)]);

  if (res.affectedRows > 0) {
    logger.info(`[StreamerDeparture] restored ${res.affectedRows} subscription(s) in ${guildId} for returning member ${userId}`);
  }
  return res.affectedRows;
}

/** What a member hears who signs up a stream that was taken off the list (by staff, or a shoutout that is over): staff put it back. */
export const takenOffText = (name) => `**${name}** was taken off the list here. Ask a moderator to put it back.`;

/** SQL (subscriptions as `sub`): the row is on the server's list. What staff removed is only in "Recently removed". */
export const ON_LIST_SQL = "(sub.departed_reason IS NULL OR sub.departed_reason <> 'manual')";

/**
 * Staff take a streamer off the list. The row keeps all its settings for DELETE_AFTER_DAYS, so "Recently removed" puts
 * it back as it was; meanwhile it is not announced, not listed, and no automatic way adds it again. A post that is up
 * keeps its record: the stream check ends the posts of paused streamers within a minute (cleanupOrphanedAnnouncements).
 * Returns the streamer's id, or null when this server has no such row.
 */
export async function removeSubscription(guildId, subscriptionId, { db = pool } = {}) {
  const [[row]] = await db.execute(
    'SELECT streamer_id FROM subscriptions WHERE subscription_id = ? AND guild_id = ?', [subscriptionId, guildId]);
  if (!row) return null;
  await db.execute(
    "UPDATE subscriptions SET paused = 1, departed_at = NOW(), departed_reason = 'manual' WHERE subscription_id = ? AND guild_id = ?",
    [subscriptionId, guildId]);
  return row.streamer_id;
}

/**
 * Announce paused or removed streamers again, because staff asked for it: Restore, "Start again", /subs restore, or
 * adding somebody who still has a row here. A row paused because the member left would be paused again by the next
 * daily sweep, so from now on it is followed for its own sake ('external'), like a partner who is not a member.
 *
 *   subscriptionIds / streamerId   which rows (neither: all of the server)
 *   departedOnly                   only rows with a leaving date ("Recently removed"), not those paused by a level rule
 *   exceptManual                   leave out what staff removed on purpose
 * Returns how many rows were started again.
 */
export async function restartSubscriptions(guildId, { subscriptionIds = null, streamerId = null, departedOnly = false, exceptManual = false } = {}, { db = pool } = {}) {
  if (subscriptionIds && !subscriptionIds.length) return 0;
  const where = ['guild_id = ?', departedOnly ? 'departed_at IS NOT NULL' : '(paused = 1 OR departed_at IS NOT NULL)'];
  const params = [guildId];
  if (subscriptionIds) { where.push(`subscription_id IN (${subscriptionIds.map(() => '?').join(',')})`); params.push(...subscriptionIds); }
  if (streamerId) { where.push('streamer_id = ?'); params.push(streamerId); }
  if (exceptManual) where.push("(departed_reason IS NULL OR departed_reason <> 'manual')");
  // One table, so the assignments run left to right: the origin is read off the reason before that is cleared.
  const [res] = await db.execute(
    `UPDATE subscriptions
        SET tracking_origin = IF(departed_reason IN ('leave','kick','ban','sweep'), 'external', tracking_origin),
            paused = 0, departed_at = NULL, departed_reason = NULL
      WHERE ${where.join(' AND ')}`, params);
  return res.affectedRows;
}

/**
 * Delete what staff removed DELETE_AFTER_DAYS ago (daily, jobs/streamer-departure-sweeper.js). Staff decided, so nobody's
 * membership is checked. A streamer removed from a Twitch team stays removed for as long as the team is followed: the
 * hourly team sync would otherwise add them straight back.
 */
export async function retireRemoved({ db = pool } = {}) {
  const [res] = await db.execute(
    `DELETE FROM subscriptions
      WHERE departed_reason = 'manual' AND team_subscription_id IS NULL AND departed_at < NOW() - INTERVAL ${DELETE_AFTER_DAYS} DAY`);
  return res.affectedRows;
}

/** How long /alerts shoutout add follows a streamer. */
export const SHOUTOUT_DAYS = 30;

/** Give one row its end date. Before migration 638 there is no such column: the streamer then stays until removed. */
export async function setShoutoutEnd(guildId, streamerId, { db = pool } = {}) {
  await db.execute(`UPDATE subscriptions SET shoutout_until = NOW() + INTERVAL ${SHOUTOUT_DAYS} DAY WHERE guild_id = ? AND streamer_id = ?`, [guildId, streamerId])
    .catch((e) => { if (e?.code !== 'ER_BAD_FIELD_ERROR') throw e; });
}

/**
 * Shoutouts whose 30 days are over leave the list like any other removal (daily, jobs/streamer-departure-sweeper.js), so
 * "Recently removed" can bring one back. It then stays: the end date is used up. Returns how many ended.
 */
export async function endShoutouts({ db = pool } = {}) {
  const [rows] = await db.execute(`SELECT sub.subscription_id, sub.guild_id FROM subscriptions sub WHERE sub.shoutout_until < NOW() AND ${ON_LIST_SQL}`)
    .catch((e) => { if (e?.code === 'ER_BAD_FIELD_ERROR') return [[]]; throw e; });
  for (const r of rows) {
    await removeSubscription(r.guild_id, r.subscription_id, { db });
    await db.execute('UPDATE subscriptions SET shoutout_until = NULL WHERE subscription_id = ?', [r.subscription_id]);
  }
  return rows.length;
}

const LEFT = {
  leave: 'Left the server', kick: 'Kicked from the server', ban: 'Banned from the server', sweep: 'No longer in the server',
  guild_left: 'The bot was not in this server',
};
const day = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });

/**
 * Why a row on the list is not announced, for the Streaming page: { kind, text, canRestart }, or null when nothing
 * holds it back. `levelGate`: the level this server's stream sign-up asks for (stream_signup_config), null without one.
 */
export function pauseState(row, { levelGate = null } = {}) {
  const platform = pausedPlatformText(row.platform);
  if (platform) return { kind: 'platform', text: platform, canRestart: false };
  if (row.gone_since && !Number(row.paused)) {
    return { kind: 'gone', text: `Twitch has had no such account since ${day(row.gone_since)}: it was deleted or banned.`, canRestart: false };
  }
  if (!Number(row.paused)) return null;
  if (row.departed_at) {
    const until = new Date(new Date(row.departed_at).getTime() + DELETE_AFTER_DAYS * 86_400_000);
    const gone = row.departed_reason === 'guild_left' ? '' : ` Taken off the list on ${day(until)}.`;
    return { kind: 'departed', text: `${LEFT[row.departed_reason] || 'Paused'} since ${day(row.departed_at)}.${gone}`, canRestart: true };
  }
  if (levelGate) return { kind: 'level', text: `Below level ${levelGate}, which this server's stream sign-up asks for.`, canRestart: true };
  return { kind: 'paused', text: 'Paused by staff or by a rule of this server.', canRestart: true };
}

/** Every subscription currently marked departed, newest first. Used by "Recently removed" and /subs list. */
export async function listDeparted(guildId = null) {
  const [rows] = await pool.execute(
    `SELECT sub.subscription_id, sub.guild_id, sub.departed_at, sub.departed_reason, sub.permanent, sub.team_subscription_id,
            s.streamer_id, s.platform, s.username, ${await linkedUserSql()} AS discord_user_id,
            DATEDIFF(NOW(), sub.departed_at) AS days_gone,
            GREATEST(0, ${DELETE_AFTER_DAYS} - DATEDIFF(NOW(), sub.departed_at)) AS days_left
       FROM subscriptions sub
       JOIN streamers s ON s.streamer_id = sub.streamer_id
      WHERE sub.departed_at IS NOT NULL ${guildId ? 'AND sub.guild_id = ?' : ''}
      ORDER BY sub.departed_at DESC`,
    guildId ? [String(guildId)] : []);
  return rows;
}
