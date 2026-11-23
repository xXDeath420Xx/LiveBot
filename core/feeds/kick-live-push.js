/*
 * Kick go-live push and fast lane (feed-latency work, 2026-11-21).
 *
 * Before: Kick go-lives were found only by the stream-check cycle (every ~3 minutes, a cycle takes ~125 s),
 * so a Kick post landed 2.5-3 minutes after the stream started (153 s and 170 s for the two live at the time).
 *
 *   push       Kick's official `livestream.status.updated` webhook (dashboard/routes/kick-webhooks.js ->
 *              services/certifried-bot/kick-events.js) calls onKickLiveStatus(): a tracked channel going live
 *              is announced at once through the same pipeline EventSub uses (checkStreamerNow with forceLive).
 *              ensureLiveSubscriptions() subscribes every TRACKED Kick channel to that one event with the app
 *              token (Kick lets an app token subscribe any channel). Only the live-status event: chat and the
 *              other events stay opt-in per channel (scripts/kick-subscribe-events.mjs, the dashboard).
 *   fast lane  every 20 s, one batched official API call (GET /public/v1/livestreams, up to 50 ids) for every
 *              tracked Kick channel. A channel that is live with no post up is announced the same way. This
 *              catches a missed webhook (or a channel whose subscription failed) within ~20 s.
 *   ids        every Kick channel's stored platform_user_id is checked against its slug (GET /channels?slug=,
 *              50 per call) before the first fast-lane pass and every 6 h. Channels added before the official API
 *              stored the legacy CHANNEL id, not the broadcaster user id (9 of 37 on 2026-11-21): that made the
 *              deprecated /livestreams batch answer 500 on every pass, and some of those numbers are other
 *              people's user ids, so their webhooks and fast-lane hits would announce the wrong channel. A
 *              stored id that differs is corrected in `streamers`; one that cannot be confirmed (slug unknown to
 *              Kick, or the corrected id already on another row) is left out of the fast lane and the webhook
 *              lookup, unless the id is a signed-in / chat-bot channel (stream_platform_accounts, tokes_channels:
 *              those ids came from Kick itself, so an unknown slug means the channel was renamed). The batch
 *              itself now uses GET /channels?broadcaster_user_id= (50 per call), which skips unknown ids.
 *   stale subs every subscription check deletes `livestream.status.updated` subscriptions that belong to no
 *              Kick streamer's current id, when that broadcaster has no other event subscribed and is not a
 *              signed-in / chat-bot channel (those carry the full event set from kick-event-subscriptions.js and
 *              are never touched). Decided from the database each time, so it survives restarts (the first
 *              version kept the old ids in memory and missed 4 after a restart).
 *   backoff    a failed pass waits 40 s, 80 s, 160 s ... up to 10 min before the next one, and the source only
 *              counts as down in feed health after an hour (webhooks and the stream-check cycle still cover
 *              go-lives while Kick's API is having trouble).
 *   repeats    each broadcast (channel + started_at) triggers at most once per 10 minutes from here, and only
 *              in its first 30 minutes, so a stream a server filters out (category filter, blocklist, paused) is
 *              not re-checked every 20 s; anything older is the stream-check cycle's job, as before.
 */
import logger from '../../utils/logger.js';
import { reportOk, reportFail } from './feed-health.js';
import { noteLiveDetected } from './latency-ledger.js';

const RETRIGGER_MS = 10 * 60_000;
const FAST_LANE_MS = Math.max(10_000, Number(process.env.KICK_FAST_LANE_MS) || 20_000);
const API = 'https://api.kick.com/public/v1/events/subscriptions';
const ID_CHECK_MS = 6 * 3600_000;
const BACKOFF_MAX_MS = 10 * 60_000;
const HEALTH = { platform: 'kick', label: 'Kick API (fast lane)', downAfterMs: 60 * 60_000 };

const unverified = new Set(); // stored ids not confirmed as the channel's broadcaster user id
let idsCheckedAt = 0;

/** Kick ids that came from Kick itself (sign-ins, chat-bot channels): trusted, and their subscriptions are not ours to prune. */
async function protectedKickIds(pool) {
    const out = new Set();
    for (const sql of [
        `SELECT platform_user_id AS id FROM stream_platform_accounts WHERE platform = 'kick'`,
        `SELECT channel_id AS id FROM tokes_channels WHERE platform = 'kick'`,
    ]) {
        try { const [rows] = await pool.execute(sql); for (const r of rows) if (r.id != null) out.add(String(r.id)); }
        catch (err) { if (err.code !== 'ER_NO_SUCH_TABLE') throw err; }
    }
    return out;
}

/**
 * Pure: ids of live-status subscriptions to delete. subs: Kick's list; knownIds: every Kick streamer's current
 * platform_user_id; protectedIds: sign-in / chat-bot channels. Only a broadcaster whose ONLY subscription is
 * livestream.status.updated (what this module creates) is pruned.
 */
export function staleLiveSubs(subs, knownIds, protectedIds = new Set()) {
    const events = new Map();
    for (const s of subs || []) {
        const b = String(s.broadcaster_user_id);
        if (!events.has(b)) events.set(b, new Set());
        events.get(b).add(s.event);
    }
    return (subs || []).filter(s => {
        const b = String(s.broadcaster_user_id);
        return s.event === 'livestream.status.updated' && events.get(b).size === 1 && !knownIds.has(b) && !protectedIds.has(b);
    }).map(s => s.id);
}

const triggered = new Map(); // `${streamerId}:${startedAt}` -> ms

/** Pure: should this sighting trigger an announce check now? Records it when yes. */
export function shouldTrigger(streamerId, startedAt, now = Date.now(), seen = triggered) {
    const key = `${streamerId}:${startedAt || 'na'}`;
    const last = seen.get(key);
    if (last && now - last < RETRIGGER_MS) return false;
    if (seen.size > 5000) for (const [k, t] of seen) if (now - t > RETRIGGER_MS) seen.delete(k);
    seen.set(key, now);
    return true;
}

/** Pure: wait before the next fast-lane pass after `fails` failures in a row. */
export function backoffMs(fails, base = FAST_LANE_MS, max = BACKOFF_MAX_MS) {
    if (!fails) return 0;
    return Math.min(max, base * 2 ** Math.min(fails, 20));
}

/**
 * Pure: compare stored ids with Kick's answer. rows: [{ streamer_id, username, platform_user_id }],
 * bySlug: Map(lower-case slug -> broadcaster_user_id). A row is fixed only when Kick knows its slug and no
 * other Kick row already holds that id. `trusted` ids (from Kick sign-ins / chat-bot channels) whose slug Kick no
 * longer knows are kept as they are: the channel was renamed.
 */
export function planIdRepairs(rows, bySlug, trusted = new Set()) {
    const held = new Map(rows.map(r => [String(r.platform_user_id), r.streamer_id]));
    const fixes = [], unresolved = [];
    for (const r of rows) {
        const real = bySlug.get(String(r.username || '').toLowerCase());
        if (real != null && String(real) === String(r.platform_user_id)) continue;
        if (real == null && trusted.has(String(r.platform_user_id))) continue;
        const owner = real != null ? held.get(String(real)) : undefined;
        if (real != null && (owner === undefined || owner === r.streamer_id)) {
            fixes.push({ streamer_id: r.streamer_id, username: r.username, from: r.platform_user_id ?? null, to: String(real) });
        } else {
            unresolved.push({ streamer_id: r.streamer_id, username: r.username, id: r.platform_user_id ?? null,
                reason: real == null ? 'slug unknown to Kick' : `id ${real} is on streamer ${owner}` });
        }
    }
    return { fixes, unresolved };
}

/** Check every Kick streamer's stored id against its slug and fix what can be fixed. */
export async function repairKickIds(d = null) {
    const { pool, kick } = d || await deps();
    const [rows] = await pool.execute(`SELECT streamer_id, username, platform_user_id FROM streamers WHERE platform = 'kick' AND username IS NOT NULL`);
    const bySlug = new Map();
    for (let i = 0; i < rows.length; i += 50) {
        for (const [k, v] of await kick.broadcasterIdsBySlug(rows.slice(i, i + 50).map(r => r.username))) bySlug.set(k, v);
    }
    const { fixes, unresolved } = planIdRepairs(rows, bySlug, await protectedKickIds(pool));
    let fixed = 0;
    for (const f of fixes) {
        const [r] = await pool.execute(`UPDATE streamers SET platform_user_id = ? WHERE streamer_id = ? AND platform = 'kick' AND (platform_user_id <=> ?)`, [f.to, f.streamer_id, f.from]);
        if (r?.affectedRows) {
            fixed++;
            logger.warn(`[KickLive] ${f.username}: stored Kick id ${f.from} was not the broadcaster user id; corrected to ${f.to} (streamer_id ${f.streamer_id})`);
        }
    }
    unverified.clear();
    for (const u of unresolved) if (u.id != null) unverified.add(String(u.id));
    if (unresolved.length) logger.info(`[KickLive] ${unresolved.length} Kick channel id(s) not confirmed, left out of the fast lane and webhook lookup: ${unresolved.map(u => `${u.username} (${u.reason})`).join(', ')}`);
    idsCheckedAt = Date.now();
    return { checked: rows.length, fixed, unresolved: unresolved.length };
}

async function deps() {
    const [{ default: pool }, sm, kick] = await Promise.all([
        import('../../utils/db.js'),
        import('../stream-manager.js'),
        import('../../utils/platforms/kick.js'),
    ]);
    return { pool, checkStreamerNow: sm.checkStreamerNow, getLiveAnnouncements: sm.getLiveAnnouncements, kick };
}

/** Webhook: livestream.status.updated for one channel. */
export async function onKickLiveStatus(event, d = null) {
    const bid = event?.broadcaster?.user_id ?? event?.broadcaster_user_id;
    if (bid == null) return 'ignored';
    reportOk('kick:webhook', { platform: 'kick', label: 'Kick webhooks (live status)' });
    if (unverified.has(String(bid))) return 'unverified';
    const { pool, checkStreamerNow } = d || await deps();
    const [rows] = await pool.execute(`SELECT streamer_id, username FROM streamers WHERE platform = 'kick' AND platform_user_id = ? LIMIT 1`, [String(bid)]);
    const streamer = rows[0];
    if (!streamer) return 'untracked';
    if (event.is_live) {
        if (!shouldTrigger(streamer.streamer_id, event.started_at)) return 'repeat';
        noteLiveDetected('kick', streamer.username, 'push', Date.now(), { override: true });
        logger.info(`[KickLive] ${streamer.username} went LIVE (webhook) — announcing (streamer_id ${streamer.streamer_id})`);
        checkStreamerNow(streamer.streamer_id, { forceLive: true }).catch(err => logger.error(`[KickLive] announce failed for ${streamer.username}: ${err.message}`));
        return 'announced';
    }
    logger.info(`[KickLive] ${streamer.username} went offline (webhook) — targeted end check`);
    checkStreamerNow(streamer.streamer_id).catch(() => {});
    return 'offline_checked';
}

/** Tracked Kick channels (active subscriptions): [{ streamer_id, username, platform_user_id }]. */
async function trackedKick(pool) {
    const [rows] = await pool.execute(
        `SELECT DISTINCT s.streamer_id, s.username, s.platform_user_id
           FROM streamers s JOIN subscriptions sub ON sub.streamer_id = s.streamer_id
          WHERE s.platform = 'kick' AND sub.paused = 0 AND s.platform_user_id REGEXP '^[0-9]+$'`);
    return rows.filter(r => !unverified.has(String(r.platform_user_id)));
}

/**
 * Pure: channels live per the batch call that have no live post up yet. Streams that started more than
 * `maxAgeMs` ago are left to the stream-check cycle (a server may filter them out on purpose; re-asking every
 * pass would only repeat that). Shared with the Twitch fast lane.
 */
export function liveWithoutPost(tracked, liveMap, announcementKeys, { platform = 'kick', now = Date.now(), maxAgeMs = 30 * 60_000 } = {}) {
    const keys = [...announcementKeys];
    const out = [];
    for (const s of tracked) {
        const live = liveMap.get(Number(s.platform_user_id)) || liveMap.get(String(s.platform_user_id));
        if (!live) continue;
        const started = Date.parse(live.started_at || '');
        if (Number.isFinite(started) && now - started > maxAgeMs) continue;
        const posted = keys.some(k => k.includes(`-${platform}-${s.username}-`));
        if (!posted) out.push({ ...s, started_at: live.started_at || null });
    }
    return out;
}

/** One fast-lane pass. Returns the channels it triggered. */
export async function fastLaneTick(d = null) {
    const dd = d || await deps();
    const { pool, checkStreamerNow, getLiveAnnouncements, kick } = dd;
    // ids first: a wrong stored id can be someone else's live stream
    if (!idsCheckedAt || Date.now() - idsCheckedAt > ID_CHECK_MS) await repairKickIds(dd);
    const tracked = await trackedKick(pool);
    if (!tracked.length) return [];
    const liveMap = new Map();
    for (let i = 0; i < tracked.length; i += 50) {
        const part = await kick.batchCheckLiveStreamers(tracked.slice(i, i + 50).map(s => Number(s.platform_user_id)), { throwOnError: true });
        for (const [k, v] of part) liveMap.set(k, v);
    }
    reportOk('kick:api', HEALTH);
    const due = liveWithoutPost(tracked, liveMap, getLiveAnnouncements().keys(), { platform: 'kick' }).filter(s => shouldTrigger(s.streamer_id, s.started_at));
    for (const s of due) {
        noteLiveDetected('kick', s.username, 'fastlane');
        logger.info(`[KickLive] ${s.username} is live with no post (fast lane) — announcing (streamer_id ${s.streamer_id})`);
        checkStreamerNow(s.streamer_id, { forceLive: true }).catch(err => logger.error(`[KickLive] fast-lane announce failed for ${s.username}: ${err.message}`));
    }
    return due;
}

/**
 * Subscribe every tracked Kick channel to livestream.status.updated (only that event). Idempotent: channels
 * that already have it are skipped. Returns { subscribed, failed, already }.
 */
export async function ensureLiveSubscriptions({ d = null, fetchImpl = globalThis.fetch } = {}) {
    const { pool, kick } = d || await deps();
    const token = await kick.getAccessToken().catch(() => null);
    if (!token) return { subscribed: 0, failed: 0, already: 0, error: 'no app token' };
    const auth = { Authorization: `Bearer ${token}` };
    const all = [];
    // GET lists the app's subscriptions; follow the cursor if Kick pages it.
    let url = API;
    for (let page = 0; url && page < 20; page++) {
        const r = await fetchImpl(url, { headers: auth, signal: AbortSignal.timeout(20000) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return { subscribed: 0, failed: 0, already: 0, error: `list ${r.status}` };
        all.push(...(j.data || []));
        url = j.pagination?.next_cursor ? `${API}?cursor=${encodeURIComponent(j.pagination.next_cursor)}` : null;
    }
    const [known] = await pool.execute(`SELECT platform_user_id FROM streamers WHERE platform = 'kick' AND platform_user_id IS NOT NULL`);
    const stale = staleLiveSubs(all, new Set(known.map(r => String(r.platform_user_id))), await protectedKickIds(pool));
    const staleSet = new Set(stale);
    const have = new Set(all.filter(s => s.event === 'livestream.status.updated' && !staleSet.has(s.id)).map(s => String(s.broadcaster_user_id)));
    const out = { subscribed: 0, failed: 0, already: 0, removed: 0 };
    // live-status subscriptions on ids no streamer has any more (legacy channel ids) deliver another broadcaster's events
    for (let i = 0; i < stale.length; i += 50) {
        const part = stale.slice(i, i + 50);
        const q = new URLSearchParams();
        part.forEach(id => q.append('id', id));
        try {
            const r = await fetchImpl(`${API}?${q}`, { method: 'DELETE', headers: auth, signal: AbortSignal.timeout(20000) });
            if (r.ok) out.removed += part.length;
            else logger.warn(`[KickLive] removing ${part.length} stale live-status subscription(s) failed: ${r.status}`);
        } catch (e) { logger.warn(`[KickLive] removing stale live-status subscriptions failed: ${e.message}`); }
    }
    for (const s of await trackedKick(pool)) {
        if (have.has(String(s.platform_user_id))) { out.already++; continue; }
        try {
            const r = await fetchImpl(API, {
                method: 'POST', signal: AbortSignal.timeout(20000),
                headers: { ...auth, 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ broadcaster_user_id: Number(s.platform_user_id), events: [{ name: 'livestream.status.updated', version: 1 }], method: 'webhook' }),
            });
            const j = await r.json().catch(() => ({}));
            const err = Array.isArray(j.data) ? j.data.find(x => x.error)?.error : null;
            if (r.ok && !err) out.subscribed++;
            else { out.failed++; logger.warn(`[KickLive] subscribe ${s.username} failed: ${r.status} ${err || ''}`); }
        } catch (e) { out.failed++; logger.warn(`[KickLive] subscribe ${s.username} failed: ${e.message}`); }
    }
    if (out.subscribed || out.failed || out.removed) logger.info(`[KickLive] live-status webhooks: ${out.subscribed} subscribed, ${out.already} already, ${out.failed} failed, ${out.removed} stale removed`);
    return out;
}

let timers = [];
let running = false;
let fails = 0;
let nextAt = 0;

/** One scheduled pass, with backoff after failures. Exported for tests. */
export async function runFastLane(now = Date.now(), tickFn = fastLaneTick) {
    if (now < nextAt) return 'waiting';
    try {
        await tickFn();
        if (fails) logger.info(`[KickLive] fast lane OK again after ${fails} failed pass(es)`);
        fails = 0; nextAt = 0;
        return 'ok';
    } catch (err) {
        fails++;
        nextAt = now + backoffMs(fails);
        reportFail('kick:api', err, HEALTH);
        logger.debug(`[KickLive] fast lane failed (${fails} in a row, next try in ${Math.round(backoffMs(fails) / 1000)} s): ${err.message}`);
        return 'failed';
    }
}

/** For tests. */
export function _resetFastLane() { fails = 0; nextAt = 0; idsCheckedAt = 0; unverified.clear(); }
export function startKickLivePush() {
    if (timers.length || process.env.KICK_LIVE_PUSH === '0') return;
    timers.push(setInterval(() => {
        if (running) return;
        running = true;
        runFastLane().finally(() => { running = false; });
    }, FAST_LANE_MS));
    // ids are checked first, so subscriptions go to the right broadcasters and stale ones are removed
    const subs = () => repairKickIds().catch(err => logger.warn(`[KickLive] id check failed: ${err.message}`))
        .then(() => ensureLiveSubscriptions()).catch(err => logger.warn(`[KickLive] subscription check failed: ${err.message}`));
    setTimeout(subs, 90_000).unref?.();
    timers.push(setInterval(subs, 6 * 3600_000));
    for (const t of timers) t.unref?.();
    logger.info(`[KickLive] fast lane every ${FAST_LANE_MS / 1000}s; live-status webhooks are checked at start and every 6 h`);
}
export function stopKickLivePush() { for (const t of timers) clearInterval(t); timers = []; }
