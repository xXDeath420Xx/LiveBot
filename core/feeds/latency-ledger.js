/*
 * Feed latency ledger and post dedupe (feed-latency work, 2026-11-21).
 *
 * One row per (platform, source post, Discord channel) in feed_latency_ledger (migration 487):
 *   published_ms  the source's own publish time (tweet snowflake, Bluesky createdAt, YouTube publish time,
 *                 TikTok create time, a stream's started_at)
 *   detected_ms   when we first saw it (push receipt or the poll that found it)
 *   sent_ms       when Discord accepted our message (the message snowflake time when we have it)
 *   path          push | poll | fastlane | catchup: how it was detected
 *
 * The same row is the dedupe guard for the social feeds. claimPost() inserts it as 'claimed' before the
 * Discord send; a second claim of the same post in the same channel (another poll, a push and a poll
 * racing, a restart that lost the in-memory cursor) is refused, so the post is never doubled. A send
 * that fails releases the claim, so the next check retries it and nothing is missed. A claim left by a
 * process that died mid-send is taken over after STALE_CLAIM_MS. A post whose text matches a post sent
 * to the same channel in the last CONTENT_WINDOW_MS under another id (a re-upload, a deleted and
 * re-posted tweet) is skipped as a duplicate.
 *
 * Every function fails OPEN: if the table is missing (before the migration) or the database errors,
 * claims succeed and records are skipped, so feeds post exactly as they did before this module.
 *
 * Each sent post also writes one "[FeedLatency] posted" log line with the three latencies, which Loki
 * ships and the Grafana dashboard "Logs: feed latency and Discord response" reads (ops/logging/dashboards/generate.mjs).
 */
import crypto from 'node:crypto';
import logger from '../../utils/logger.js';

export const STALE_CLAIM_MS = 10 * 60_000;
export const CONTENT_WINDOW_MS = 10 * 60_000;

const TWITTER_EPOCH = 1288834974657n;
const DISCORD_EPOCH = 1420070400000n;
const TID_ALPHABET = '234567abcdefghijklmnopqrstuvwxyz';

/** Publish time (ms) of a tweet from its snowflake id, or null. */
export function twitterIdToMs(id) {
    try {
        const n = BigInt(String(id));
        if (n < (1n << 22n)) return null; // pre-snowflake ids carry no time
        return Number((n >> 22n) + TWITTER_EPOCH);
    } catch { return null; }
}

/** Creation time (ms) of a Discord snowflake (message id), or null. */
export function discordIdToMs(id) {
    try { return Number((BigInt(String(id)) >> 22n) + DISCORD_EPOCH); } catch { return null; }
}

/** Time (ms) encoded in an AT Protocol TID record key (13 base32-sortable chars, 53 bits of microseconds), or null. */
export function tidToMs(rkey) {
    const s = String(rkey || '');
    if (!/^[234567a-z]{13}$/.test(s)) return null;
    let n = 0n;
    for (const ch of s) n = (n << 5n) | BigInt(TID_ALPHABET.indexOf(ch));
    const micros = n >> 10n; // the low 10 bits are the clock id
    const ms = Number(micros / 1000n);
    return ms > 1_500_000_000_000 && ms < 4_000_000_000_000 ? ms : null;
}

/** ms from a Date, ISO string or number; null when it is not a sane time. */
export function toMs(v) {
    if (v == null || v === '') return null;
    const ms = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(String(v));
    return Number.isFinite(ms) && ms > 1_000_000_000_000 ? ms : null;
}

/** Short stable hash of a post's text: case, whitespace and links ignored. null for empty text. */
export function contentHash(text) {
    const norm = String(text || '')
        .toLowerCase()
        .replace(/https?:\/\/\S+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    if (norm.length < 8) return null; // "gm", "live!" etc. repeat legitimately
    return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 32);
}

/** p-th percentile (0..100) of an array of numbers (nearest-rank). null for an empty array. */
export function percentile(values, p) {
    const v = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!v.length) return null;
    const idx = Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1));
    return v[idx];
}

export function summarize(values) {
    const v = values.filter(Number.isFinite);
    return { n: v.length, p50: percentile(v, 50), p95: percentile(v, 95), max: v.length ? Math.max(...v) : null };
}

/** The three latencies of a row; any missing timestamp gives null for the ones it is part of. */
export function latencies({ publishedMs, detectedMs, sentMs }) {
    const d = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, b - a) : null);
    return { detect_ms: d(publishedMs, detectedMs), send_ms: d(detectedMs, sentMs), total_ms: d(publishedMs, sentMs) };
}

let dbPromise = null;
async function defaultDb() {
    dbPromise ??= import('../../utils/db.js').then(m => m.default);
    return dbPromise;
}

let warned = false;
function failOpen(err, what) {
    if (!warned || err?.code !== 'ER_NO_SUCH_TABLE') {
        logger.debug(`[FeedLatency] ${what} skipped: ${err?.code || err?.message}`);
    }
    warned = true;
}

const clip = (s, n) => (s == null ? null : String(s).slice(0, n));

/**
 * Claim a post for a channel before sending it.
 * @returns {Promise<{ok: boolean, reason?: string, unfinished?: boolean, ref?: object}>}  ok=false: already sent/claimed, or a duplicate;
 *   unfinished: claimed but not sent (yet): another check is at it, or a process ended in the middle and it is taken over later
 */
export async function claimPost(p, { db, now = Date.now() } = {}) {
    const ref = {
        platform: clip(p.platform, 16), sourceId: clip(p.sourceId, 191), channelId: clip(p.channelId, 20),
        guildId: clip(p.guildId, 20), feedId: p.feedId != null ? String(p.feedId).slice(0, 32) : null,
        kind: clip(p.kind || 'post', 8), path: clip(p.path || 'poll', 12), contentHash: p.contentHash || null,
        publishedMs: toMs(p.publishedAt) ?? null, detectedMs: toMs(p.detectedAt) ?? now,
    };
    if (!ref.platform || !ref.sourceId || !ref.channelId) return { ok: true, ref: null };
    let conn;
    try {
        conn = db || await defaultDb();
        if (ref.contentHash) {
            const [dups] = await conn.execute(
                `SELECT source_id FROM feed_latency_ledger
                  WHERE platform = ? AND channel_id = ? AND content_hash = ? AND source_id <> ?
                    AND status = 'sent' AND sent_ms > ? LIMIT 1`,
                [ref.platform, ref.channelId, ref.contentHash, ref.sourceId, now - CONTENT_WINDOW_MS]);
            if (dups.length) return { ok: false, reason: `same text as ${dups[0].source_id}` };
        }
        const [ins] = await conn.execute(
            `INSERT IGNORE INTO feed_latency_ledger
               (platform, kind, source_id, channel_id, guild_id, feed_id, content_hash, path, status, published_ms, detected_ms, claimed_ms)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?)`,
            [ref.platform, ref.kind, ref.sourceId, ref.channelId, ref.guildId, ref.feedId, ref.contentHash, ref.path,
                ref.publishedMs, ref.detectedMs, now]);
        if (ins.affectedRows === 1) return { ok: true, ref };
        // Already there: a claim left by a process that died mid-send is taken over; anything else is a duplicate.
        const [take] = await conn.execute(
            `UPDATE feed_latency_ledger SET claimed_ms = ?, path = ?, detected_ms = COALESCE(detected_ms, ?)
              WHERE platform = ? AND source_id = ? AND channel_id = ? AND status = 'claimed' AND claimed_ms < ?`,
            [now, ref.path, ref.detectedMs, ref.platform, ref.sourceId, ref.channelId, now - STALE_CLAIM_MS]);
        if (take.affectedRows === 1) return { ok: true, ref };
        const row = await conn.execute('SELECT status FROM feed_latency_ledger WHERE platform = ? AND source_id = ? AND channel_id = ?', [ref.platform, ref.sourceId, ref.channelId])
            .then(([rows]) => rows?.[0], () => null);
        return { ok: false, reason: 'already posted', ...(row?.status === 'claimed' ? { unfinished: true } : {}) };
    } catch (err) {
        failOpen(err, 'claim');
        return { ok: true, ref: null };
    }
}

/** The post went out: store the send time and message id and log the latency line. */
export async function markSent(ref, { messageId = null, sentAt = null, db, extra = null } = {}) {
    if (!ref) return null;
    // Discord's own accept time (the message snowflake) when it is plausible; our clock otherwise.
    const now = Date.now();
    const snow = messageId ? discordIdToMs(messageId) : null;
    const sentMs = toMs(sentAt) ?? (snow && Math.abs(now - snow) < 5 * 60_000 ? snow : now);
    const lat = latencies({ publishedMs: ref.publishedMs, detectedMs: ref.detectedMs, sentMs });
    logLatency(ref, lat, extra);
    try {
        const conn = db || await defaultDb();
        await conn.execute(
            `UPDATE feed_latency_ledger SET status = 'sent', sent_ms = ?, message_id = ?, total_ms = ?, detect_ms = ?, send_ms = ?
              WHERE platform = ? AND source_id = ? AND channel_id = ?`,
            [sentMs, clip(messageId, 20), lat.total_ms, lat.detect_ms, lat.send_ms, ref.platform, ref.sourceId, ref.channelId]);
    } catch (err) { failOpen(err, 'markSent'); }
    return lat;
}

/** The send failed: drop the claim so the next check retries the post. */
export async function releaseClaim(ref, { db } = {}) {
    if (!ref) return;
    try {
        const conn = db || await defaultDb();
        await conn.execute(
            `DELETE FROM feed_latency_ledger WHERE platform = ? AND source_id = ? AND channel_id = ? AND status = 'claimed'`,
            [ref.platform, ref.sourceId, ref.channelId]);
    } catch (err) { failOpen(err, 'release'); }
}

/**
 * A post we chose not to send (type filter, duplicate text): recorded as 'skipped' so it is not reconsidered,
 * and the reason is kept for the report.
 */
export async function markSkipped(ref, reason, { db } = {}) {
    if (!ref) return;
    try {
        const conn = db || await defaultDb();
        await conn.execute(
            `UPDATE feed_latency_ledger SET status = 'skipped', note = ? WHERE platform = ? AND source_id = ? AND channel_id = ?`,
            [clip(reason, 120), ref.platform, ref.sourceId, ref.channelId]);
    } catch (err) { failOpen(err, 'skip'); }
}

/** Ids among `sourceIds` already sent or claimed in this channel (for cursor-free "is this new?" checks). */
export async function knownIds(platform, channelId, sourceIds, { db } = {}) {
    const ids = [...new Set(sourceIds.map(String))].slice(0, 200);
    if (!ids.length) return new Set();
    try {
        const conn = db || await defaultDb();
        const [rows] = await conn.execute(
            `SELECT source_id FROM feed_latency_ledger WHERE platform = ? AND channel_id = ? AND source_id IN (${ids.map(() => '?').join(',')})`,
            [platform, String(channelId), ...ids]);
        return new Set(rows.map(r => r.source_id));
    } catch (err) {
        failOpen(err, 'knownIds');
        return new Set();
    }
}

/**
 * A go-live post (stream-manager makes it and dedupes it itself; this only records it).
 * sourceId is `<streamer_id>:<started_at seconds>` so each broadcast is one row per channel.
 * note 'cooldown': the post was held back by stream-manager's re-announcement cooldown (core/feeds/reannounce-cooldown.js);
 * its total_ms is the cooldown, not pipeline latency, so the GoLiveSlow p95 (jobs/go-live-speed-watch.js) leaves it out
 * and its log line carries delay="cooldown" for the Grafana go-live panels.
 * note 'catchup' (CATCHUP_NOTE, 2026-11-29): the stream was already live before we could have announced it (see
 * goLiveCatchUp); its total_ms is how long it had been live, not pipeline latency. Left out the same way, log line
 * delay="catchup" plus catchup="subscription" | "restart".
 */
export const COOLDOWN_NOTE = 'cooldown';
export const CATCHUP_NOTE = 'catchup';

/** When this process started: a stream that went live before it could not have been announced by it any sooner. */
export const PROCESS_START_MS = Date.now();
/**
 * A restart catch-up needs the stream to have started at least this long before the process: a stream that began
 * just before a restart (or a crash, or each start of a crash loop) is still timed, so a slow pipeline around
 * restarts keeps showing in the p95 instead of hiding behind them.
 */
export const RESTART_GRACE_MS = 5 * 60_000;

/**
 * Pure: why a NEW go-live post is a catch-up rather than a timed go-live, or null when it is a real one.
 *   'subscription'  the subscription (this server + channel) was created after the stream started: a streamer added
 *                   while live (dashboard, team roster sync, auto-track). Incident 2026-11-29 02:50 UTC: seven Twitch
 *                   streamers live for hours were added in one server; their first posts made the GoLiveSlow p95 332 min.
 *   'restart'       the stream started more than RESTART_GRACE_MS before this process did (deploy, crash, restart):
 *                   our downtime, not latency. Inside the grace it counts as a normal go-live.
 * (stream-manager adds a third, 'filter': the subscription's category / title filter held the broadcast back until it
 * matched; that needs its in-process memory of the held broadcast, so it is not decided here.)
 * subscriptionCreatedAt: ms / Date / ISO, or null when unknown (rows older than migration 520, or before it ran).
 */
export function catchUpReason({ startedAt, subscriptionCreatedAt = null, processStartMs = PROCESS_START_MS, restartGraceMs = RESTART_GRACE_MS }) {
    const started = toMs(startedAt);
    if (!started) return null;
    const created = toMs(subscriptionCreatedAt);
    if (created && created > started) return 'subscription';
    if (Number.isFinite(processStartMs) && started < processStartMs - restartGraceMs) return 'restart';
    return null;
}

/**
 * subscriptions.created_at (migration 520) as ms, or null: no id, column not there yet, no value (rows from before the
 * migration) or a database error. UNIX_TIMESTAMP of the TIMESTAMP column is exact whatever the session time zone.
 */
export async function subscriptionCreatedMs(subscriptionId, { db } = {}) {
    if (subscriptionId == null || subscriptionId === '') return null;
    try {
        const conn = db || await defaultDb();
        const [rows] = await conn.execute(
            'SELECT UNIX_TIMESTAMP(created_at) * 1000 AS created_ms FROM subscriptions WHERE subscription_id = ?', [String(subscriptionId)]);
        const v = Array.isArray(rows) && rows[0] ? Number(rows[0].created_ms) : NaN;
        return Number.isFinite(v) && v > 0 ? Math.round(v) : null;
    } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') failOpen(err, 'subscriptionCreatedMs');
        return null;
    }
}

/** catchUpReason for a go-live post of this subscription (one indexed read, only for a NEW post). Never throws. */
export async function goLiveCatchUp({ startedAt, subscriptionId }, { db, processStartMs = PROCESS_START_MS, restartGraceMs = RESTART_GRACE_MS } = {}) {
    if (!toMs(startedAt)) return null;
    const created = await subscriptionCreatedMs(subscriptionId, { db });
    return catchUpReason({ startedAt, subscriptionCreatedAt: created, processStartMs, restartGraceMs });
}

export async function recordGoLive({ platform, streamerId, startedAt, channelId, guildId, messageId, detectedAt, path, note = null, catchUp = null }, { db } = {}) {
    const publishedMs = toMs(startedAt);
    // A sighting from before this broadcast started belongs to an earlier one: count it as seen now.
    if (publishedMs && toMs(detectedAt) && toMs(detectedAt) < publishedMs - 60_000) detectedAt = null;
    const sourceId = `${streamerId}:${publishedMs ? Math.floor(publishedMs / 1000) : 'na'}`;
    const ref = {
        platform: clip(platform, 16), sourceId, channelId: clip(channelId, 20), guildId: clip(guildId, 20), feedId: null,
        kind: 'live', path: clip(path || 'poll', 12), contentHash: null, publishedMs, detectedMs: toMs(detectedAt) ?? Date.now(),
    };
    try {
        const conn = db || await defaultDb();
        await conn.execute(
            `INSERT IGNORE INTO feed_latency_ledger
               (platform, kind, source_id, channel_id, guild_id, path, status, published_ms, detected_ms, claimed_ms, note)
             VALUES (?, 'live', ?, ?, ?, ?, 'claimed', ?, ?, ?, ?)`,
            [ref.platform, ref.sourceId, ref.channelId, ref.guildId, ref.path, ref.publishedMs, ref.detectedMs, Date.now(), clip(note, 120)]);
    } catch (err) { failOpen(err, 'goLive'); }
    const extra = note ? { delay: note, ...(note === CATCHUP_NOTE && catchUp ? { catchup: catchUp } : {}) } : null;
    return markSent(ref, { messageId, db, extra });
}

/**
 * Did this exact broadcast (streamer + its started_at) already get a go-live post in this channel? recordGoLive keys
 * the row on `${streamerId}:${startedAt seconds}`, so a stream that started a day ago and was posted then still
 * matches after a restart, even when the tracking row in live_announcements is gone (a post someone deleted, or the
 * B-5 channel-wide delete). stream-manager uses it before a NEW post so a long stream is not announced again as
 * "went live" hours later (audit D-4: one server got 7 such posts at 04:30, up to 37 h after the start).
 * Fails open (false) without a start time, the table, or the database.
 */
export async function goLivePosted({ platform, streamerId, startedAt, channelId }, { db } = {}) {
    const publishedMs = toMs(startedAt);
    if (!publishedMs || !platform || !streamerId || !channelId) return false;
    try {
        const conn = db || await defaultDb();
        const [rows] = await conn.execute(
            `SELECT 1 FROM feed_latency_ledger WHERE platform = ? AND source_id = ? AND channel_id = ? AND kind = 'live' AND status = 'sent' LIMIT 1`,
            [clip(platform, 16), `${streamerId}:${Math.floor(publishedMs / 1000)}`, clip(channelId, 20)]);
        return rows.length > 0;
    } catch (err) { failOpen(err, 'goLivePosted'); return false; }
}

/**
 * A NEW go-live post for a stream that already had one in this channel, and started long enough ago that this is a
 * re-post rather than a fresh go-live. Pure. 15 minutes covers a post that failed and is being retried right away.
 */
export const LATE_REPOST_MS = 15 * 60_000;
export function isLateRepost({ startedAt, alreadyPosted, now = Date.now() }) {
    const ms = toMs(startedAt);
    return !!alreadyPosted && !!ms && now - ms > LATE_REPOST_MS;
}

function logLatency(ref, lat, extra) {
    // Stream starts that are hours old (a new subscription, a bot that was away) are not detection latency;
    // they are logged but flagged so the dashboard's percentiles can leave them out.
    const late = lat.total_ms != null && lat.total_ms > 6 * 3600_000;
    logger.info(`[FeedLatency] posted ${ref.platform} ${ref.kind}`, {
        platform: ref.platform, kind: ref.kind, path: ref.path, source_id: ref.sourceId,
        total_ms: lat.total_ms, detect_ms: lat.detect_ms, send_ms: lat.send_ms, backlog: late ? 1 : 0,
        ...(extra || {}),
    });
}

/**
 * Remembers when a stream was first seen live in this process, so the go-live row can say when it was
 * detected (EventSub receipt, Kick webhook, fast lane or the poll) even though the post is made later in
 * stream-manager. Entries expire after an hour.
 */
const firstSeen = new Map();
export function noteLiveDetected(platform, username, path, at = Date.now(), { override = false } = {}) {
    const key = `${platform}:${String(username || '').toLowerCase()}`;
    const cur = firstSeen.get(key);
    // A push (EventSub, Kick webhook) is a fresh go-live by definition and replaces an older sighting.
    if (cur && !override && at - cur.at < 3600_000) return;
    if (firstSeen.size > 5000) firstSeen.clear();
    firstSeen.set(key, { at, path });
}
export function liveDetection(platform, username, now = Date.now()) {
    const cur = firstSeen.get(`${platform}:${String(username || '').toLowerCase()}`);
    return cur && now - cur.at < 3600_000 ? cur : null;
}
export function forgetLiveDetection(platform, username) {
    firstSeen.delete(`${platform}:${String(username || '').toLowerCase()}`);
}
