/*
 * The queries behind the insight pages. They read the rollup tables (migration 495) and the small moderation
 * tables, scoped to one server (every query has guild_id = ?), and hand the rows to the pure functions in
 * insights-logic.js. Each takes the pool, so tests run them against fixtures (tests/insights-db.test.js).
 *
 *   loadServerInsights(db, guildId, { channels, tz })   heatmap (28 days), channels (30 days), flow + retention (26 weeks),
 *                                                       announced streamers live / not live (28 days)
 *   loadModAccuracy(db, guildId, { days })              per-detector accuracy, actions, reversals, signatures, trend
 *   loadGoLiveSpeed(db, { now })                        p50 / p95 per platform: last 30 min, 24 h, 7 and 30 days, daily p95
 *   loadTopWriters(db, { days, n })                     the servers that write the most to the message store
 */
import { activityHeatmap, channelHealth, weeklyFlow, streamEffect, modAccuracy, goLiveSpeed, topWriters, percentile, DAY_MS, BACKLOG_MS, weekStartMs, isoDay } from './insights-logic.js';
import { COOLDOWN_NOTE, CATCHUP_NOTE } from '../feeds/latency-ledger.js';

const missing = (err) => err?.code === 'ER_NO_SUCH_TABLE';
async function rowsOr(db, sql, params, fallback = []) {
    try { const [r] = await db.query(sql, params); return r; } catch (err) { if (missing(err) || err?.code === 'ER_BAD_FIELD_ERROR') return fallback; throw err; }
}

export async function loadServerInsights(db, guildId, { channels = [], tz = 'UTC', now = Date.now(), trackedSinceMs = null } = {}) {
    const g = String(guildId);
    const todayUtc = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    const heatFrom = new Date(todayUtc - 28 * DAY_MS);
    const heatTo = new Date(todayUtc);
    const hours = await rowsOr(db,
        'SELECT hour_utc, messages FROM guild_activity_hourly WHERE guild_id = ? AND hour_utc >= ? AND hour_utc < ?', [g, heatFrom, heatTo]);
    const chan = await rowsOr(db,
        'SELECT channel_id, SUM(messages) AS messages FROM guild_channel_daily WHERE guild_id = ? AND day >= ? GROUP BY channel_id',
        [g, isoDay(todayUtc - 30 * DAY_MS)]);
    const flowRows = await rowsOr(db,
        "SELECT DATE_FORMAT(day, '%Y-%m-%d') AS day, joins, leaves FROM guild_member_flow_daily WHERE guild_id = ? AND day >= ?",
        [g, isoDay(weekStartMs(now) - 26 * 7 * DAY_MS)]);
    const cohorts = await rowsOr(db,
        `SELECT DATE_FORMAT(week_start, '%Y-%m-%d') AS week, joined, stayed_7d, known_7d, stayed_30d, known_30d
           FROM guild_retention_weekly WHERE guild_id = ? AND week_start >= ? ORDER BY week_start`,
        [g, isoDay(weekStartMs(now) - 25 * 7 * DAY_MS)]);
    const [[state]] = await db.query("SELECT DATE_FORMAT(MAX(last_run_at), '%Y-%m-%dT%H:%i:%sZ') AS at FROM metrics_rollup_state").catch(() => [[{}]]);
    if (trackedSinceMs == null) {
        // The first day with any counted message (the rollup reaches back 90 days), so a server added last week is
        // not told its channels are dead.
        const [first] = await rowsOr(db, "SELECT DATE_FORMAT(MIN(day), '%Y-%m-%d') AS d FROM guild_channel_daily WHERE guild_id = ?", [g], [{}]);
        trackedSinceMs = first?.d ? Date.parse(`${first.d}T00:00:00Z`) : now;
    }

    // Every stream of a streamer this server announces that touches the 28 days (unix times: no session timezone in between).
    const streams = await rowsOr(db,
        `SELECT u.id, MAX(u.username) AS username, MAX(u.platform) AS platform, UNIX_TIMESTAMP(MAX(u.stream_start)) AS s,
                UNIX_TIMESTAMP(MAX(COALESCE(u.stream_end, u.last_seen_at, u.stream_start))) AS e
           FROM subscriptions sub JOIN stream_uptime u ON u.streamer_id = sub.streamer_id
          WHERE sub.guild_id = ? AND sub.departed_at IS NULL AND u.stream_start >= ? AND u.stream_start < ?
          GROUP BY u.id`, [g, new Date(heatFrom.getTime() - 2 * DAY_MS), heatTo]);

    const weeks = weeklyFlow(flowRows, { weeks: 26, now });
    const byWeek = new Map(cohorts.map(c => [c.week, c]));
    const retention = weeks.map(w => {
        const c = byWeek.get(w.week) || {};
        const n = (k) => Number(c[k]) || 0;
        return { week: w.week, joined: n('joined'), stayed_7d: n('stayed_7d'), known_7d: n('known_7d'), stayed_30d: n('stayed_30d'), known_30d: n('known_30d') };
    }).filter(r => r.joined > 0);
    const sum = (k) => retention.reduce((s, r) => s + r[k], 0);
    return {
        guildId: g,
        updatedAt: state?.at || null,
        heatmap: activityHeatmap(hours, tz, { days: 28 }),
        channels: channelHealth(chan, channels, { windowDays: 30, now, trackedSinceMs }),
        flow: weeks,
        streams: streamEffect(streams.map(r => ({ username: r.username, platform: r.platform, start: Number(r.s) * 1000, end: Number(r.e) * 1000 })),
            hours, flowRows, { from: heatFrom.getTime(), to: heatTo.getTime(), sinceMs: trackedSinceMs }),
        retention,
        retentionTotals: {
            joined: sum('joined'),
            rate7: sum('known_7d') ? sum('stayed_7d') / sum('known_7d') : null,
            rate30: sum('known_30d') ? sum('stayed_30d') / sum('known_30d') : null,
        },
    };
}

const parseJson = (s) => { if (s == null) return null; if (typeof s === 'object') return s; try { return JSON.parse(s); } catch { return null; } };

export async function loadModAccuracy(db, guildId, { days = 90, now = Date.now() } = {}) {
    const g = String(guildId);
    const since = new Date(now - Math.max(days, 400) * DAY_MS);
    const raw = await rowsOr(db,
        `SELECT id, source, action_taken, created_at,
                JSON_EXTRACT(evidence, '$.auto_escalation') AS auto,
                JSON_EXTRACT(evidence, '$.ai_mod.signals') AS signals,
                JSON_UNQUOTE(JSON_EXTRACT(evidence, '$.ai_mod.band')) AS band,
                JSON_UNQUOTE(JSON_EXTRACT(evidence, '$.ai_mod.key')) AS ckey
           FROM phishing_detections WHERE guild_id = ? AND created_at >= ? ORDER BY id DESC LIMIT 20000`, [g, since]);
    const detections = raw.map(r => ({
        id: r.id, source: r.source, action_taken: r.action_taken, created_at: r.created_at,
        auto: parseJson(r.auto), signals: parseJson(r.signals), band: r.band && r.band !== 'null' ? r.band : null,
        key: r.ckey && r.ckey !== 'null' ? r.ckey : null,
    }));
    const windowSince = new Date(now - days * DAY_MS);
    const labels = await rowsOr(db,
        'SELECT detection_id, detector, label, source, created_at FROM ai_mod_labels WHERE guild_id = ? AND created_at >= ?', [g, windowSince]);
    const reviews = await rowsOr(db,
        'SELECT kind, status, found_at, decided_at FROM name_filter_reviews WHERE guild_id = ? AND found_at >= ?', [g, windowSince]);
    const waves = await rowsOr(db, 'SELECT created_at, undone_by FROM raid_waves WHERE guild_id = ? AND created_at >= ?', [g, windowSince]);
    const keys = [...new Set(detections.filter(d => d.key && (d.signals || []).some(s => /^signature_/.test(String(s)))).map(d => d.key))].slice(0, 1000);
    let sharedKeys = new Set();
    if (keys.length) {
        const shared = await rowsOr(db,
            `SELECT value_hash FROM ai_mod_signatures
              WHERE kind = 'text' AND value_hash IN (?) AND source_guild_id IS NOT NULL AND source_guild_id <> ?`, [keys, g]);
        sharedKeys = new Set(shared.map(r => r.value_hash));
    }
    return modAccuracy({ detections, labels, reviews, waves, sharedKeys, days, now });
}

export async function loadGoLiveSpeed(db, { now = Date.now() } = {}) {
    const since = now - 30 * DAY_MS;
    const all = await rowsOr(db,
        `SELECT platform, total_ms, sent_ms, note FROM feed_latency_ledger
          WHERE kind = 'live' AND status = 'sent' AND sent_ms >= ? AND total_ms IS NOT NULL`, [since]);
    // Posts held back by the re-announcement cooldown, and catch-up posts for streams that were live before we could
    // announce them (new subscription, restart), are not pipeline latency: counted apart, not in the percentiles, the
    // same rows jobs/go-live-speed-watch.js (GoLiveSlow) leaves out.
    const rows = all.filter(r => r.note !== COOLDOWN_NOTE && r.note !== CATCHUP_NOTE);
    const pick = (ms) => goLiveSpeed(rows.filter(r => Number(r.sent_ms) >= now - ms));
    const [[noStart]] = await db.query(
        "SELECT COUNT(*) AS n FROM feed_latency_ledger WHERE kind = 'live' AND status = 'sent' AND sent_ms >= ? AND total_ms IS NULL", [since])
        .catch(() => [[{ n: 0 }]]);
    // Daily p95 per platform (UTC days) for the small multiples.
    const daily = new Map();
    for (const r of rows) {
        const v = Number(r.total_ms);
        if (!(v >= 0 && v <= BACKLOG_MS)) continue;
        const d = isoDay(Number(r.sent_ms));
        const k = `${r.platform}|${d}`;
        if (!daily.has(k)) daily.set(k, []);
        daily.get(k).push(v);
    }
    const days = [];
    const todayUtc = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
    for (let t = todayUtc - 29 * DAY_MS; t <= todayUtc; t += DAY_MS) days.push(isoDay(t));
    const platforms = [...new Set(rows.map(r => r.platform))].sort();
    return {
        windows: { m30: pick(30 * 60_000), h24: pick(DAY_MS), d7: pick(7 * DAY_MS), d30: pick(30 * DAY_MS) },
        daily: platforms.map(p => ({ platform: p, days: days.map(d => { const v = daily.get(`${p}|${d}`) || []; return { day: d, n: v.length, p95: percentile(v, 95) }; }) })),
        backlog: rows.filter(r => Number(r.total_ms) > BACKLOG_MS).length,
        withoutStart: Number(noStart?.n) || 0,
        cooldownHeld: all.filter(r => r.note === COOLDOWN_NOTE).length,
        catchUp: all.filter(r => r.note === CATCHUP_NOTE).length,
    };
}

export async function loadTopWriters(db, { days = 7, n = 20, names = new Map(), now = Date.now() } = {}) {
    const since = isoDay(now - (days - 1) * DAY_MS);
    const rows = await rowsOr(db,
        `SELECT guild_id, SUM(log_rows) AS log_rows, SUM(log_bytes) AS log_bytes, SUM(revision_rows) AS revision_rows, SUM(revision_bytes) AS revision_bytes
           FROM guild_write_volume_daily WHERE day >= ? GROUP BY guild_id`, [since]);
    let nameMap = names;
    if (!nameMap.size && rows.length) {
        const named = await rowsOr(db, 'SELECT guild_id, guild_name FROM guilds WHERE guild_id IN (?)', [rows.map(r => r.guild_id)]);
        nameMap = new Map(named.map(r => [String(r.guild_id), r.guild_name]));
    }
    return { days, since, ...topWriters(rows, { n, names: nameMap }) };
}
