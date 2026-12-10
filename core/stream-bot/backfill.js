/*
 * Stream bot: history backfill (2026-11-22, stream-events-investigation.md). The event log (stream_bot_events) starts
 * when a channel is linked, so "90 days" and the all-time labels could not see anything older. CertiFried already
 * keeps older history for Twitch (the analytics tables) and Kick (tokes_kick_events); this copies it into the event log.
 *
 * No side effects: rows go straight to the store (store.insertEvent: the INSERT and the /privacy name index), never
 * through ingest, so no automation runs, nothing reaches the live feed, Studio, overlays or alerts, and no chat is sent.
 * This module is handed no engine, feed, hub or chat sender at all.
 *
 * Marked: every row has a dedupe_key starting with 'bf:' (BACKFILL_PREFIX) and metadata.backfilled = true, with
 * metadata.backfillSource (the table) and metadata.backfillRow (its id) where there is one. remove() deletes them.
 *
 * Idempotent: each row's dedupe_key is a natural key of what happened (channel, viewer, time), and the event log is
 * unique on (profile_id, dedupe_key), so a second run adds nothing.
 *
 * Only what happened before the channel was linked (stream_bot_channels.linked_at) is copied: from then on the live
 * path recorded it already (checked for the owner in the investigation, section 3).
 *
 * Twitch sources (broadcaster id = the linked channel):
 *   twitch_stream_sessions     stream.online at started_at, stream.offline at ended_at (title, category, viewers)
 *   twitch_follower_changes    follow: 'add' rows with a followed_at (viewer id, login, name; the time Twitch reports)
 *   twitch_bits_usage          bits.used (kind, power-up, message); a 'cheer' row also gives a cheer, as the live path does
 *   twitch_raid_events         raid: incoming only (raider, viewers)
 *   twitch_redemption_events   redemption: custom rewards (reward, cost, input, status, redemption id)
 *   twitch_resub_messages      resub (tier, months, message)
 *   twitch_stream_snapshots    the per-minute counters: follows, subs, gifted subs, Bits and raids that the named tables
 *                              above do not explain become rows with no viewer (a sub whose name was never stored, for
 *                              one). They carry metadata.unnamed = true and timePrecision 'minute' (the minute the
 *                              counter was written). Tier and name stay null: nothing is made up.
 *   twitch_follower_snapshot holds follower ids with no dates, so it gives no follow events.
 *   Helix GET /channels/followers (2026-11-23): every follower whose followed_at falls inside the event log's retention
 *   window (FOLLOWER_WINDOW_DAYS, 90) and before the link becomes a follow, with the same dedupe key as a
 *   twitch_follower_changes follow, so a follower found in both is one row. Read with the Stream bot grant's token
 *   (moderator:read:followers), newest first, 100 a page, stopping at the first follower older than the window; Twitch's
 *   Ratelimit-Remaining / Ratelimit-Reset are respected and a 429 waits for the reset (createHelixFollowers). Without a
 *   usable grant this source is skipped and the result says why; the stored sources still run.
 *
 * Kick source: tokes_kick_events (the stored webhook payloads), read with the live converter (events.js normaliseKick).
 * YouTube: nothing to copy (CertiFried keeps no YouTube history outside the event log).
 *
 *   twitchHistoryEvents(src, { channelId, until })   → events (pure)        src: rows from loadTwitch()
 *   kickHistoryEvents(rows, { channelId, until })     → events (pure)
 *   helixFollowerEvents(list, { channelId, since, until }) → follow events (pure); list: Helix /channels/followers rows
 *   createHelixFollowers({ auth, fetchImpl, clientId, sleep, logger })
 *     (profileId, broadcasterId, { since }) → [{ user_id, user_login, user_name, followed_at }] newest first, down to `since`
 *   createBackfill({ db, store, prefix, logger, followers })   followers: the function above (none: no Helix source)
 *     .forChannel(profileId, platform, channelId, { dryRun })  → { platform, channelId, until, added: {type: n}, existing, total }
 *     .forProfile(profileId, { dryRun })                       → [ per channel ]
 *     .soon(profileId, platform, channelId)                    the link hook: runs later, never throws, never waits
 *     .remove(profileId)                                       → rows deleted
 *
 * Tested in tests/stream-bot-backfill.test.js.
 */
import { normaliseKick } from './events.js';
import { SESSION_TYPES } from './session.js';

export const BACKFILL_PREFIX = 'bf:';
export const BACKFILL_TYPES = Object.freeze([...SESSION_TYPES, 'stream.online', 'stream.offline']);
const KEEP = new Set(BACKFILL_TYPES);
const SNAP_MATCH_MS = 120_000;   // a named event belongs to the first counter minute written within 2 minutes after it
const SNAP_MAX_PER_MINUTE = 500;  // unnamed rows from one counter minute (a follow-bot wave), at most

const ms = (v) => { if (v == null) return NaN; const d = v instanceof Date ? v : new Date(v); return d.getTime(); };
const ok = (v) => Number.isFinite(ms(v));
const iso = (v) => new Date(ms(v)).toISOString().slice(0, 19) + 'Z';
const s = (v, max = 100) => (v == null || v === '' ? null : String(v).slice(0, max));
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : null; };
const pos = (v) => Math.max(0, Math.round(Number(v) || 0));

function who(id, login, name) {
    if (id == null && login == null && name == null) return null;
    return { id: id == null ? null : String(id).slice(0, 64), login: login ? String(login).toLowerCase().slice(0, 100) : null, name: s(name || login), roles: [] };
}

function mk(type, { platform = 'twitch', channelId, user = null, amount = null, currency = null, message = null, metadata = {}, at, key, source, row = null, raw = null }) {
    const d = new Date(ms(at));
    return {
        platform, type, channelId: String(channelId), user, amount: amount == null ? null : Number(amount), currency, raw,
        message: message == null ? null : String(message).slice(0, 1000),
        metadata: { ...metadata, backfilled: true, backfillSource: source, ...(row != null && n(row) != null ? { backfillRow: n(row) } : {}) },
        occurredAt: d, createdAt: d, dedupeKey: `${BACKFILL_PREFIX}${key}`.slice(0, 120),
    };
}

/**
 * The Twitch history as event-log rows. src: { sessions, follows, bits, raids, redemptions, resubs, snapshots } (any may
 * be missing). Only rows strictly before `until` (the link time) are used.
 */
export function twitchHistoryEvents(src = {}, { channelId, until = null } = {}) {
    const bid = String(channelId);
    const cut = until == null ? Infinity : ms(until);
    const before = (v) => ok(v) && ms(v) < cut;
    const out = [];
    const base = { channelId: bid };

    for (const r of src.sessions || []) {
        if (!before(r.started_at)) continue;
        const meta = { streamId: null, title: s(r.title_at_start, 200), category: s(r.primary_category_name, 100) };
        out.push(mk('stream.online', { ...base, at: r.started_at, key: `tw:on:${bid}:${iso(r.started_at)}`, source: 'twitch_stream_sessions', row: r.id, metadata: meta }));
        if (before(r.ended_at) && ms(r.ended_at) >= ms(r.started_at)) {
            out.push(mk('stream.offline', { ...base, at: r.ended_at, key: `tw:off:${bid}:${iso(r.started_at)}`, source: 'twitch_stream_sessions', row: r.id,
                metadata: { startedAt: new Date(ms(r.started_at)).toISOString(), minutes: n(r.duration_minutes), peakViewers: n(r.peak_viewers), avgViewers: n(r.avg_viewers) } }));
        }
    }

    // Named events, each also kept as { at, kind, weight } to explain the per-minute counters below.
    const named = [];
    for (const r of src.follows || []) {
        if (r.change_type && r.change_type !== 'add') continue;
        if (!before(r.followed_at) || (r.user_id == null && r.user_login == null)) continue;
        out.push(mk('follow', { ...base, at: r.followed_at, user: who(r.user_id, r.user_login, r.user_name), source: 'twitch_follower_changes', row: r.id,
            key: `tw:follow:${bid}:${r.user_id ?? r.user_login}:${iso(r.followed_at)}` }));
        named.push({ at: ms(r.followed_at), kind: 'follow', weight: 1 });
    }
    for (const r of src.bits || []) {
        if (!before(r.occurred_at)) continue;
        const bits = pos(r.bits);
        const u = who(r.user_id, r.user_login, null);
        const k = `${bid}:${r.user_id ?? r.user_login ?? 'anon'}:${iso(r.occurred_at)}:${bits}`;
        const kind = s(r.usage_type, 20);
        out.push(mk('bits.used', { ...base, at: r.occurred_at, user: u, amount: bits, currency: 'bits', message: r.message_text ?? null, source: 'twitch_bits_usage', row: r.id,
            key: `tw:bits:${k}`, metadata: { kind, powerUp: s(r.power_up_type, 48) } }));
        if (kind === 'cheer') {
            out.push(mk('cheer', { ...base, at: r.occurred_at, user: u, amount: bits, currency: 'bits', message: r.message_text ?? null, source: 'twitch_bits_usage', row: r.id,
                key: `tw:cheer:${k}`, metadata: { anonymous: !u } }));
        }
        named.push({ at: ms(r.occurred_at), kind: 'bits', weight: bits });
    }
    for (const r of src.raids || []) {
        if ((r.direction && r.direction !== 'in') || !before(r.occurred_at)) continue;
        const v = pos(r.viewers);
        out.push(mk('raid', { ...base, at: r.occurred_at, user: who(r.other_user_id, r.other_user_login, null), amount: v, currency: 'viewers', source: 'twitch_raid_events', row: r.id,
            key: `tw:raid:${bid}:${r.other_user_id ?? r.other_user_login ?? 'unknown'}:${iso(r.occurred_at)}`, metadata: { viewers: v } }));
        named.push({ at: ms(r.occurred_at), kind: 'raid', weight: 1 });
    }
    for (const r of src.redemptions || []) {
        if ((r.reward_kind && r.reward_kind !== 'custom') || !before(r.redeemed_at)) continue;
        out.push(mk('redemption', { ...base, at: r.redeemed_at, user: who(r.redeemer_user_id ?? null, r.redeemer_user_login, r.redeemer_user_name ?? null), amount: n(r.reward_cost), currency: 'points',
            message: r.user_input || null, source: 'twitch_redemption_events', row: r.id,
            key: r.redemption_id ? `tw:redeem:${r.redemption_id}` : `tw:redeem:${bid}:${r.redeemer_user_login ?? 'unknown'}:${r.reward_id ?? ''}:${iso(r.redeemed_at)}`,
            metadata: { reward: s(r.reward_title, 200), rewardId: s(r.reward_id, 64), redemptionId: s(r.redemption_id, 64), status: s(r.status, 20) } }));
    }
    for (const r of src.resubs || []) {
        if (!before(r.occurred_at)) continue;
        const months = n(r.cumulative_months);
        out.push(mk('resub', { ...base, at: r.occurred_at, user: who(r.user_id, r.user_login, null), amount: months, currency: 'months', message: r.message ?? null,
            source: 'twitch_resub_messages', row: r.id, key: `tw:resub:${bid}:${r.user_id ?? r.user_login ?? 'unknown'}:${iso(r.occurred_at)}`,
            metadata: { tier: s(r.tier, 8), months, streak: n(r.streak_months), duration: n(r.duration_months) } }));
        named.push({ at: ms(r.occurred_at), kind: 'sub', weight: 1 });
    }

    // Per-minute counters: what the named rows do not explain.
    const snaps = (src.snapshots || []).filter((r) => before(r.recorded_at)).map((r) => ({
        at: ms(r.recorded_at), left: { follow: pos(r.follow_count), sub: pos(r.sub_count), gift: pos(r.gift_sub_count), bits: pos(r.bit_count), raid: pos(r.raid_in_count) },
    })).sort((a, b) => a.at - b.at);
    for (const x of snaps) x.left.sub = Math.max(0, x.left.sub - x.left.gift);   // each gifted sub is also a sub notification for its recipient
    for (const e of named.sort((a, b) => a.at - b.at)) {
        let w = e.weight;
        for (const x of snaps) {
            if (x.at < e.at) continue;
            if (x.at - e.at > SNAP_MATCH_MS || w <= 0) break;
            const take = Math.min(w, x.left[e.kind]);
            x.left[e.kind] -= take;
            w -= take;
        }
    }
    for (const x of snaps) {
        const at = new Date(x.at);
        const meta = { unnamed: true, timePrecision: 'minute' };
        const key = (kind, i) => `tw:snap:${kind}:${bid}:${iso(at)}:${i}`;
        for (let i = 0; i < Math.min(SNAP_MAX_PER_MINUTE, x.left.follow); i++) out.push(mk('follow', { ...base, at, source: 'twitch_stream_snapshots', key: key('follow', i), metadata: meta }));
        for (let i = 0; i < Math.min(SNAP_MAX_PER_MINUTE, x.left.sub); i++) out.push(mk('sub', { ...base, at, source: 'twitch_stream_snapshots', key: key('sub', i), metadata: { ...meta, tier: null, isGift: false } }));
        if (x.left.gift > 0) out.push(mk('gift_sub', { ...base, at, amount: x.left.gift, currency: 'subs', source: 'twitch_stream_snapshots', key: key('gift', 0), metadata: { ...meta, tier: null, count: x.left.gift } }));
        if (x.left.bits > 0) out.push(mk('cheer', { ...base, at, amount: x.left.bits, currency: 'bits', source: 'twitch_stream_snapshots', key: key('bits', 0), metadata: { ...meta } }));
        for (let i = 0; i < Math.min(SNAP_MAX_PER_MINUTE, x.left.raid); i++) out.push(mk('raid', { ...base, at, source: 'twitch_stream_snapshots', key: key('raid', i), metadata: meta }));
    }
    return out.sort((a, b) => a.occurredAt - b.occurredAt);
}

/** Kick's stored webhook payloads (tokes_kick_events rows: id, event_type, payload, created_at) as event-log rows. */
export function kickHistoryEvents(rows = [], { channelId, until = null } = {}) {
    const bid = String(channelId);
    const cut = until == null ? Infinity : ms(until);
    const out = [];
    for (const r of rows || []) {
        let p = r.payload;
        if (typeof p === 'string') { try { p = JSON.parse(p); } catch { continue; } }   // payloads were cut at 8000 characters
        if (!p || typeof p !== 'object') continue;
        const ev = normaliseKick(String(r.event_type), p);
        if (!ev || !KEEP.has(ev.type) || String(ev.channelId) !== bid) continue;
        // The payload's own time where Kick sends one, else when the webhook was stored (normaliseKick would say "now").
        const own = r.event_type === 'livestream.status.updated' ? (p.is_live ? p.started_at : p.ended_at) : p.created_at;
        const at = ok(own) ? new Date(ms(own)) : new Date(ms(r.created_at));
        if (!ok(at) || ms(at) >= cut) continue;
        const key = ev.type === 'stream.online' ? `kk:on:${bid}:${iso(at)}` : ev.type === 'stream.offline' ? `kk:off:${bid}:${iso(at)}` : `kk:${r.id}`;
        out.push({ ...ev, metadata: { ...(ev.metadata || {}), backfilled: true, backfillSource: 'tokes_kick_events', backfillRow: n(r.id) },
            occurredAt: at, createdAt: at, dedupeKey: `${BACKFILL_PREFIX}${key}`.slice(0, 120) });
    }
    return out.sort((a, b) => a.occurredAt - b.occurredAt);
}

export const FOLLOWER_WINDOW_DAYS = 90;   // stream_bot_events retention (data_retention_policy); older rows would be swept at once

/** Helix /channels/followers rows as follow events: only followed_at in [since, until). Same key as twitchHistoryEvents' follows. */
export function helixFollowerEvents(list = [], { channelId, since = null, until = null } = {}) {
    const bid = String(channelId);
    const lo = since == null ? -Infinity : ms(since);
    const hi = until == null ? Infinity : ms(until);
    const out = [];
    const seen = new Set();
    for (const f of list || []) {
        if (!f || f.user_id == null || !ok(f.followed_at)) continue;
        const t = ms(f.followed_at);
        if (t < lo || t >= hi) continue;
        const key = `tw:follow:${bid}:${f.user_id}:${iso(f.followed_at)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(mk('follow', { channelId: bid, at: f.followed_at, user: who(f.user_id, f.user_login, f.user_name), source: 'helix_channels_followers', key }));
    }
    return out.sort((a, b) => a.occurredAt - b.occurredAt);
}

/**
 * Page Helix GET /channels/followers for a broadcaster with the profile's Stream bot grant (moderator:read:followers),
 * newest first, until a follower is older than `since` (or the list ends, or maxPages). Rate limits: when
 * Ratelimit-Remaining is down to `reserve`, wait until Ratelimit-Reset; a 429 waits for the reset and tries again (3 times).
 * A 401 refreshes the token once. Tokens are never logged. Throws on other errors (the caller reports it and goes on).
 */
export function createHelixFollowers({ auth, fetchImpl = (...a) => fetch(...a), clientId = process.env.TWITCH_CLIENT_ID, sleep = (t) => new Promise((r) => setTimeout(r, t)),
    now = () => Date.now(), logger = null, maxPages = 200, reserve = 5 } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBot] ${msg}`, meta); } catch { /* ignore */ } };
    const waitFor = (res) => {
        const reset = Number(res.headers?.get?.('ratelimit-reset'));
        return Number.isFinite(reset) && reset > 0 ? Math.min(60_000, Math.max(250, reset * 1000 - now() + 250)) : 2_000;
    };
    return async function followers(profileId, broadcasterId, { since = null } = {}) {
        const lo = since == null ? -Infinity : ms(since);
        let tok = await auth.token(profileId, { need: ['moderator:read:followers'] });
        const out = [];
        let cursor = null;
        for (let page = 0; page < maxPages; page++) {
            const qs = new URLSearchParams({ broadcaster_id: String(broadcasterId), first: '100' });
            if (cursor) qs.set('after', cursor);
            let res;
            for (let attempt = 0; ; attempt++) {
                res = await fetchImpl(`https://api.twitch.tv/helix/channels/followers?${qs}`, { headers: { 'Client-Id': clientId || '', Authorization: `Bearer ${tok.token}` } });
                if (res.status === 401 && attempt === 0) { tok = await auth.token(profileId, { need: ['moderator:read:followers'], force: true }); continue; }
                if (res.status === 429 && attempt < 3) { const w = waitFor(res); log('info', 'follower backfill: Twitch rate limit, waiting', { ms: w }); await sleep(w); continue; }
                break;
            }
            if (!res.ok) { const e = new Error(`Twitch answered HTTP ${res.status} for the follower list`); e.status = res.status; throw e; }
            const body = await res.json();
            const rows = Array.isArray(body?.data) ? body.data : [];
            let older = false;
            for (const f of rows) {
                if (ok(f.followed_at) && ms(f.followed_at) < lo) { older = true; break; }
                out.push({ user_id: f.user_id, user_login: f.user_login, user_name: f.user_name, followed_at: f.followed_at });
            }
            cursor = body?.pagination?.cursor || null;
            if (older || !cursor || !rows.length) break;
            const left = Number(res.headers?.get?.('ratelimit-remaining'));
            if (Number.isFinite(left) && left <= reserve) await sleep(waitFor(res));
        }
        return out;
    };
}

const missingTable = (err) => err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146);

export const SOURCE_TABLES = Object.freeze({
    sessions: 'twitch_stream_sessions', follows: 'twitch_follower_changes', bits: 'twitch_bits_usage', raids: 'twitch_raid_events',
    redemptions: 'twitch_redemption_events', resubs: 'twitch_resub_messages', snapshots: 'twitch_stream_snapshots', kick: 'tokes_kick_events',
});

export function createBackfill({ db, store, prefix = 'stream_bot_', logger = null, tables = {}, followers = null, now = () => Date.now() } = {}) {
    if (!db || !store) throw new Error('createBackfill needs db and store');
    const S = { ...SOURCE_TABLES, ...tables };   // tests point these at throwaway copies
    for (const t of Object.values(S)) if (!/^[a-z0-9_]{1,64}$/.test(t)) throw new Error('bad source table name');
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBot] ${msg}`, meta); } catch { /* ignore */ } };
    const q = async (sql, params = []) => {
        try { return (await db.query(sql, params))[0]; } catch (err) { if (missingTable(err)) return []; throw err; }
    };

    async function loadTwitch(bid, until) {
        const p = [String(bid), until];
        const [sessions, follows, bits, raids, redemptions, resubs, snapshots] = await Promise.all([
            q(`SELECT id, started_at, ended_at, duration_minutes, peak_viewers, avg_viewers, primary_category_name, title_at_start
               FROM ${S.sessions} WHERE broadcaster_id = ? AND started_at < ? ORDER BY started_at`, p),
            q(`SELECT id, user_id, user_login, user_name, change_type, followed_at FROM ${S.follows}
               WHERE broadcaster_id = ? AND change_type = 'add' AND followed_at IS NOT NULL AND followed_at < ?`, p),
            q(`SELECT id, user_id, user_login, bits, usage_type, power_up_type, message_text, occurred_at FROM ${S.bits} WHERE broadcaster_id = ? AND occurred_at < ?`, p),
            q(`SELECT id, direction, other_user_id, other_user_login, viewers, occurred_at FROM ${S.raids} WHERE broadcaster_id = ? AND direction = 'in' AND occurred_at < ?`, p),
            q(`SELECT id, reward_id, reward_title, reward_cost, redeemer_user_login, redeemer_user_id, redeemer_user_name, user_input, status, redeemed_at, redemption_id, reward_kind
               FROM ${S.redemptions} WHERE broadcaster_id = ? AND reward_kind = 'custom' AND redeemed_at < ?`, p),
            q(`SELECT id, user_id, user_login, tier, cumulative_months, streak_months, duration_months, message, occurred_at FROM ${S.resubs}
               WHERE broadcaster_id = ? AND occurred_at < ?`, p),
            q(`SELECT recorded_at, follow_count, sub_count, gift_sub_count, bit_count, raid_in_count FROM ${S.snapshots}
               WHERE broadcaster_id = ? AND recorded_at < ? AND (follow_count > 0 OR sub_count > 0 OR gift_sub_count > 0 OR bit_count > 0 OR raid_in_count > 0)`, p),
        ]);
        return { sessions, follows, bits, raids, redemptions, resubs, snapshots };
    }
    async function loadKick(channelId, until) {
        return q(`SELECT id, event_type, payload, created_at FROM ${S.kick} WHERE channel_id = ? AND created_at < ? AND event_type <> 'chat.message.sent' ORDER BY id`,
            [String(channelId), until]);
    }

    async function forChannel(profileId, platform, channelId, { dryRun = false } = {}) {
        const pid = Number(profileId);
        const ch = (await store.listChannels(pid)).find((c) => c.platform === platform && String(c.platform_user_id) === String(channelId));
        const res = { profileId: pid, platform, channelId: String(channelId), until: null, added: {}, existing: 0, total: 0, dryRun: !!dryRun };
        if (!ch) return { ...res, skipped: 'not linked to this profile' };
        // Up to the link, or to the first event the live path stored for this channel if that is earlier (a channel that was
        // unlinked and linked again keeps its live rows; copying them again would count them twice).
        const [live] = await q(`SELECT MIN(occurred_at) AS at FROM \`${prefix}events\` WHERE profile_id = ? AND platform = ? AND channel_id = ? AND is_test = 0
            AND COALESCE(dedupe_key, '') NOT LIKE 'bf:%'`, [pid, platform, String(channelId)]);
        let until = ch.linked_at ? new Date(ch.linked_at) : new Date();
        if (live?.at && ms(live.at) < ms(until)) until = new Date(live.at);
        res.until = until.toISOString();
        let events = [];
        if (platform === 'twitch') {
            events = twitchHistoryEvents(await loadTwitch(channelId, until), { channelId, until });
            if (typeof followers === 'function') {
                const since = new Date(now() - FOLLOWER_WINDOW_DAYS * 86_400_000);
                try {
                    const list = await followers(pid, channelId, { since });
                    const fromHelix = helixFollowerEvents(list, { channelId, since, until });
                    const have = new Set(events.map((e) => e.dedupeKey));
                    events = [...events, ...fromHelix.filter((e) => !have.has(e.dedupeKey))];
                    res.helixFollowers = { listed: list.length, inWindow: fromHelix.length, since: since.toISOString() };
                } catch (err) {
                    res.helixFollowers = { skipped: String(err?.message || 'failed').slice(0, 200) };
                    log('warn', 'history backfill: Twitch follower list skipped', { profileId: pid, error: res.helixFollowers.skipped });
                }
            }
        }
        else if (platform === 'kick') events = kickHistoryEvents(await loadKick(channelId, until), { channelId, until });
        else return { ...res, skipped: 'no stored history for this platform' };
        res.total = events.length;
        for (const ev of events) {
            const fresh = dryRun ? !(await store.seenDedupe(pid, ev.dedupeKey)) : (await store.insertEvent(pid, ev)) !== null;
            if (fresh) res.added[ev.type] = (res.added[ev.type] || 0) + 1;
            else res.existing++;
        }
        log('info', dryRun ? 'history backfill (dry run)' : 'history backfill', { profileId: pid, platform, channelId: String(channelId), until: res.until, added: res.added, existing: res.existing });
        return res;
    }

    async function forProfile(profileId, opts = {}) {
        const out = [];
        for (const c of await store.listChannels(Number(profileId))) out.push(await forChannel(profileId, c.platform, c.platform_user_id, opts));
        return out;
    }

    function soon(profileId, platform, channelId) {
        const t = setTimeout(() => {
            forChannel(profileId, platform, channelId).catch((err) => log('warn', 'history backfill failed', { profileId: Number(profileId), platform, error: err?.message }));
        }, 1000);
        t.unref?.();
    }

    async function remove(profileId) {
        const r = await q(`DELETE FROM \`${prefix}events\` WHERE profile_id = ? AND dedupe_key LIKE 'bf:%'`, [Number(profileId)]);
        return Number(r?.affectedRows || 0);
    }

    return { forChannel, forProfile, soon, remove, loadTwitch, loadKick };
}

export default { createBackfill, createHelixFollowers, twitchHistoryEvents, kickHistoryEvents, helixFollowerEvents, BACKFILL_PREFIX, BACKFILL_TYPES, SOURCE_TABLES, FOLLOWER_WINDOW_DAYS };
