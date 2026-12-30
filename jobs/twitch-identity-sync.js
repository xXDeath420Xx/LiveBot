/*
 * Keep tracked Twitch identities correct.
 *
 * Two failure modes, one cause: we stored a NAME where we needed an ID.
 *
 *   1. Legacy setup scripts wrote placeholder platform_user_id values — the username itself, or
 *      "<username>_pending". Those rows cannot survive a rename and cannot be looked up by id.
 *   2. Twitch usernames change. Tracking keyed on the name silently breaks: go-live checks resolve
 *      nothing, the streamer looks permanently offline, and nobody notices because there is no
 *      error — just silence.
 *
 * Resolving by numeric id fixes both. The id never changes, so a rename shows up as "the login for
 * id 12345 is different from what we stored", and we update the name rather than losing the
 * streamer.
 *
 * Read-only against Twitch and write-only to usernames/ids — subscriptions are never touched, so a
 * rename can never cost someone their tracking.
 *
 * YouTube channels that were stored under their UC… code get their handle as the name (nameYouTubeCodes).
 * An account Twitch no longer has (deleted or banned) is only remembered (streamers.gone_since, migration 635), so the
 * servers that follow it can be told (core/feed-problems.js and the Streaming page).
 */
import cron from '../core/schedule.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

let task = null;
let running = false;

const isNumericId = v => typeof v === 'string' && /^[0-9]+$/.test(v);

const lookUp = async (keys, by) => (await import('../utils/platforms/twitch-api.js')).getTwitchUsers(keys, by);

/**
 * Look accounts up 100 at a time. A batch without a single answer says nothing about its accounts: getTwitchUsers gives
 * an empty list when Twitch is down, and that must not read as "all 100 are gone".
 * @returns {Promise<{ found: Map<string, object>, asked: Set<string> }>} asked = the keys whose batch was answered
 */
async function lookUpAll(keys, by, getUsers) {
  const found = new Map();
  const asked = new Set();
  for (let i = 0; i < keys.length; i += 100) {
    const batch = keys.slice(i, i + 100);
    const users = await getUsers(batch, by);
    if (!users.length) continue;
    for (const u of users) found.set(by === 'id' ? String(u.id) : u.login.toLowerCase(), u);
    for (const k of batch) asked.add(k);
  }
  return { found, asked };
}

/** Remember since when these accounts are gone, and forget it for the ones that are back. */
export async function rememberGone(goneIds, backIds, { db = pool } = {}) {
  const marks = (list) => list.map(() => '?').join(',');
  try {
    if (goneIds.length) await db.execute(`UPDATE streamers SET gone_since = NOW() WHERE gone_since IS NULL AND streamer_id IN (${marks(goneIds)})`, goneIds);
    for (let i = 0; i < backIds.length; i += 500) {
      const part = backIds.slice(i, i + 500);
      await db.execute(`UPDATE streamers SET gone_since = NULL WHERE gone_since IS NOT NULL AND streamer_id IN (${marks(part)})`, part);
    }
  } catch (err) {
    if (err.code !== 'ER_BAD_FIELD_ERROR') throw err;   // before migration 635: nothing to remember it in
  }
}

/**
 * Give rows that never got a real id one, by resolving their stored username once.
 * @returns {Promise<{fixed:number, gone:string[]}>}
 */
export async function backfillMissingIds({ dryRun = false, getUsers = lookUp } = {}) {
  const [rows] = await pool.execute(
    `SELECT streamer_id, username, platform_user_id FROM streamers
     WHERE platform = 'twitch'
       AND (platform_user_id IS NULL OR platform_user_id = '' OR platform_user_id NOT REGEXP '^[0-9]+$')`);
  if (!rows.length) return { fixed: 0, gone: [] };

  const logins = [...new Set(rows.map(r => (r.username || '').toLowerCase()).filter(Boolean))];
  const { found, asked } = await lookUpAll(logins, 'login', getUsers);

  let fixed = 0;
  const gone = [], goneIds = [], backIds = [];
  for (const r of rows) {
    const login = (r.username || '').toLowerCase();
    const u = found.get(login);
    if (!u) {
      gone.push(r.username);
      if (asked.has(login)) goneIds.push(r.streamer_id);
      continue;
    }
    backIds.push(r.streamer_id);
    if (!dryRun) {
      await pool.execute(
        'UPDATE streamers SET platform_user_id = ?, username = ? WHERE streamer_id = ?',
        [u.id, u.login, r.streamer_id]);
    }
    fixed++;
  }
  if (!dryRun) await rememberGone(goneIds, backIds);
  return { fixed, gone };
}

/**
 * Re-resolve every id-keyed Twitch streamer and correct any username that has changed.
 * @returns {Promise<{checked:number, renamed:number, missing:string[]}>}
 */
export async function syncUsernames({ dryRun = false, getUsers = lookUp } = {}) {
  const [rows] = await pool.execute(
    `SELECT streamer_id, username, platform_user_id FROM streamers
     WHERE platform = 'twitch' AND platform_user_id REGEXP '^[0-9]+$'`);
  if (!rows.length) return { checked: 0, renamed: 0, missing: [] };

  const ids = [...new Set(rows.map(r => r.platform_user_id))];
  const { found: byId, asked } = await lookUpAll(ids, 'id', getUsers);

  let renamed = 0;
  const missing = [], goneIds = [], backIds = [];
  for (const r of rows) {
    if (!asked.has(String(r.platform_user_id))) continue;   // Twitch did not answer for this batch
    const u = byId.get(String(r.platform_user_id));
    // A id that resolves to nothing means the account was deleted or permanently banned. The row is
    // left alone deliberately (an account can come back); its servers are told instead.
    if (!u) { missing.push(`${r.username} (${r.platform_user_id})`); goneIds.push(r.streamer_id); continue; }
    backIds.push(r.streamer_id);
    if (u.login.toLowerCase() === (r.username || '').toLowerCase()) continue;

    logger.info(`[TwitchIdentity] ${r.username} → ${u.login} (id ${r.platform_user_id} unchanged)`, { category: 'streams' });
    if (!dryRun) {
      await pool.execute(
        'UPDATE streamers SET username = ?, normalized_username = ? WHERE streamer_id = ?',
        [u.login, u.login.toLowerCase(), r.streamer_id]);
    }
    renamed++;
  }
  if (!dryRun) await rememberGone(goneIds, backIds);
  return { checked: rows.length, renamed, missing };
}

/**
 * A YouTube channel found by auto-track was stored under its UC… code, so its posts said "UC... is LIVE on YouTube" (LIVE-13,
 * 2026-12-29). Its handle is put there instead; the code stays in platform_user_id. Not while it is live: the post that is up is
 * kept under the old name.
 * @returns {Promise<number>} how many got a name
 */
export async function nameYouTubeCodes({ handles = null } = {}) {
  const [rows] = await pool.execute(
    `SELECT s.streamer_id, s.username FROM streamers s
     WHERE s.platform = 'youtube' AND s.username REGEXP '^UC[A-Za-z0-9_-]{22}$'
       AND NOT EXISTS (SELECT 1 FROM live_announcements la WHERE la.streamer_id = s.streamer_id)`);
  if (!rows.length) return 0;
  const names = await (handles || (await import('../utils/platforms/youtube-resolve.js')).youtubeHandles)(rows.map(r => r.username));
  let named = 0;
  for (const r of rows) {
    const handle = names.get(r.username);
    if (!handle) continue;
    try {
      await pool.execute('UPDATE streamers SET username = ? WHERE streamer_id = ?', [handle, r.streamer_id]);
      named++;
    } catch (error) {
      // Another server added the same channel by its handle: a name is stored once per platform, so this row keeps its code.
      if (error.code !== 'ER_DUP_ENTRY') throw error;
    }
  }
  return named;
}

async function runOnce() {
  if (running) return logger.warn('[TwitchIdentity] previous run still going, skipping');
  running = true;
  try {
    const back = await backfillMissingIds();
    if (back.fixed) logger.info(`[TwitchIdentity] backfilled ${back.fixed} missing Twitch id(s)`, { category: 'streams' });
    if (back.gone.length) logger.warn(`[TwitchIdentity] ${back.gone.length} tracked name(s) do not resolve on Twitch: ${back.gone.slice(0, 20).join(', ')}`, { category: 'streams' });

    const sync = await syncUsernames();
    logger.info(`[TwitchIdentity] checked ${sync.checked} streamer(s), ${sync.renamed} renamed`, { category: 'streams' });
    if (sync.missing.length) {
      logger.warn(`[TwitchIdentity] ${sync.missing.length} id(s) no longer resolve (deleted or banned); their servers see it on the Streaming page: ${sync.missing.slice(0, 20).join(', ')}`, { category: 'streams' });
    }

    const named = await nameYouTubeCodes();
    if (named) logger.info(`[TwitchIdentity] ${named} YouTube channel(s) got their name instead of their code`, { category: 'streams' });
  } catch (error) {
    logger.error('[TwitchIdentity] sync failed', { error: error.message, category: 'streams' });
  } finally {
    running = false;
  }
}

/** Daily at 04:20 — renames are rare, and this is a full sweep of every tracked account. */
export function startTwitchIdentitySync() {
  if (task) return logger.warn('[TwitchIdentity] scheduler already running');
  task = cron.schedule('20 4 * * *', runOnce, { name: 'twitch-names' });
  logger.info('[TwitchIdentity] scheduler started (daily 04:20)');
  setTimeout(() => runOnce().catch(() => {}), 90_000);   // once shortly after boot
}

export function stopTwitchIdentitySync() {
  if (task) { task.stop(); task = null; logger.info('[TwitchIdentity] scheduler stopped'); }
}

export default { startTwitchIdentitySync, stopTwitchIdentitySync, backfillMissingIds, syncUsernames, nameYouTubeCodes };
