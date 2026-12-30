/*
 * Server insights and platform metrics: the pure parts (no DB, no Discord), so every number on the pages is
 * unit-tested (tests/insights-logic.test.js). The SQL that feeds them is core/insights/rollups.js; the pages are
 * dashboard/routes/features/insights.js (server staff) and dashboard/routes/platform-metrics.js (owner console).
 *
 *   resolveZone / zoneParts   the server's timezone (guild_settings.timezone: IANA, or a legacy "UTC+5:30")
 *   activityHeatmap           hourly UTC counts -> weekday x hour grid in that zone (DST-correct per hour)
 *   channelHealth             30-day counts per channel -> busiest, quietest, dead (threads folded into parents)
 *   memberFlow                join and leave events -> per-day joins/leaves and weekly retention cohorts
 *   modAccuracy               detections, staff labels, the review queue and raid waves -> per-detector accuracy
 *   goLiveSpeed               go-live latencies -> p50 / p95 per platform and which are over their threshold
 *   topWriters                write-volume rows -> the servers that write the most
 *
 * Privacy: nothing here takes or returns a member id except memberFlow, which only counts (no ids leave it).
 */

export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
const HOUR_MS = 3_600_000;

// ── time zones ──────────────────────────────────────────────────────────────

/**
 * The zone to show a server's hours in. IANA names are used as they are (DST-aware); a legacy fixed offset
 * ("UTC-7", "UTC+5:30") becomes a fixed shift; anything else (unset, unknown) is UTC.
 * @returns {{ kind: 'iana'|'offset'|'utc', tz: string, offsetMs: number, label: string, configured: boolean }}
 */
export function resolveZone(raw) {
    const s = typeof raw === 'string' ? raw.trim() : '';
    const m = s.match(/^UTC([+-])(\d{1,2})(?::(\d{2}))?$/i);
    if (m) {
        const ms = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * HOUR_MS + Number(m[3] || 0) * 60_000);
        return { kind: ms ? 'offset' : 'utc', tz: 'UTC', offsetMs: ms, label: ms ? s.toUpperCase() : 'UTC', configured: true };
    }
    if (s && s.toUpperCase() !== 'UTC') {
        try {
            new Intl.DateTimeFormat('en-US', { timeZone: s });
            return { kind: 'iana', tz: s, offsetMs: 0, label: s, configured: true };
        } catch { /* not a zone */ }
    }
    return { kind: 'utc', tz: 'UTC', offsetMs: 0, label: 'UTC', configured: s.toUpperCase() === 'UTC' };
}

const fmtCache = new Map();
function partsFormatter(tz) {
    let f = fmtCache.get(tz);
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
        fmtCache.set(tz, f);
    }
    return f;
}
const WD = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };

/** Weekday (0 = Monday) and hour (0-23) of an instant in a zone, plus the minute (non-zero for half-hour zones). */
export function zoneParts(ms, zone) {
    if (zone.kind !== 'iana') {
        const d = new Date(ms + (zone.offsetMs || 0));
        return { weekday: (d.getUTCDay() + 6) % 7, hour: d.getUTCHours(), minute: d.getUTCMinutes() };
    }
    const p = {};
    for (const x of partsFormatter(zone.tz).formatToParts(new Date(ms))) p[x.type] = x.value;
    return { weekday: WD[p.weekday] ?? 0, hour: Number(p.hour) % 24, minute: Number(p.minute) || 0 };
}

const toMs = (v) => (v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z')));

// ── activity heatmap ────────────────────────────────────────────────────────

/**
 * rows: [{ hour_utc, messages }] (one per UTC hour that had messages). Each UTC hour is placed by where it starts
 * in the server's zone, so a DST change moves the hours as the members lived them.
 * @returns {{ grid: number[][], max: number, total: number, zone: string, kind: string, halfHour: boolean, days: number }}
 *   grid[weekday 0=Mon][hour] = messages; days = how many of each weekday the window held (for averages).
 */
export function activityHeatmap(rows, rawZone, { days = 28 } = {}) {
    const zone = resolveZone(rawZone);
    const grid = Array.from({ length: 7 }, () => new Array(24).fill(0));
    let total = 0;
    let halfHour = false;
    for (const r of rows || []) {
        const n = Number(r.messages) || 0;
        const ms = toMs(r.hour_utc);
        if (!n || !Number.isFinite(ms)) continue;
        const p = zoneParts(ms, zone);
        if (p.minute) halfHour = true;
        grid[p.weekday][p.hour] += n;
        total += n;
    }
    const max = Math.max(0, ...grid.flat());
    return { grid, max, total, zone: zone.label, kind: zone.kind, configured: zone.configured, halfHour, days };
}

// ── channels ────────────────────────────────────────────────────────────────

/** Channel kinds a member can post in directly and that are listed when silent (text, announcement, forum, media). */
export const POSTABLE_TYPES = new Set([0, 5, 15, 16]);
export const THREAD_TYPES = new Set([10, 11, 12]);

/**
 * counts: [{ channel_id, messages }] over the window. channels: the server's channels now
 *   [{ id, name, type, parentId, viewable, createdAt(ms) }] (threads included when the bot has them cached).
 * Thread messages count for the thread's parent. Ids we cannot place (deleted channels, archived threads the bot
 * no longer has) are summed as `other`. A channel is "dead" when it is postable, the bot can read it, it is older
 * than the window, and it had no message in it. Tracking that began inside the window is reported as `partial`.
 */
export function channelHealth(counts, channels, { windowDays = 30, now = Date.now(), trackedSinceMs = null, limit = 10 } = {}) {
    const byId = new Map((channels || []).map(c => [String(c.id), c]));
    const per = new Map();
    let other = 0;
    let total = 0;
    for (const r of counts || []) {
        const n = Number(r.messages) || 0;
        if (!n) continue;
        total += n;
        let c = byId.get(String(r.channel_id));
        if (c && THREAD_TYPES.has(Number(c.type)) && c.parentId) c = byId.get(String(c.parentId)) || null;
        if (!c) { other += n; continue; }
        per.set(c.id, (per.get(c.id) || 0) + n);
    }
    const windowStart = now - windowDays * DAY_MS;
    const listed = (channels || []).filter(c => POSTABLE_TYPES.has(Number(c.type)));
    const active = listed.filter(c => per.get(c.id) > 0)
        .map(c => ({ id: c.id, name: c.name, type: Number(c.type), messages: per.get(c.id), share: total ? per.get(c.id) / total : 0 }));
    const busiest = [...active].sort((a, b) => b.messages - a.messages || a.name.localeCompare(b.name)).slice(0, limit);
    const quietest = [...active].sort((a, b) => a.messages - b.messages || a.name.localeCompare(b.name)).slice(0, limit);
    const silent = listed.filter(c => !(per.get(c.id) > 0));
    const dead = silent.filter(c => c.viewable !== false && !(Number(c.createdAt) > windowStart))
        .map(c => ({ id: c.id, name: c.name, type: Number(c.type) }))
        .sort((a, b) => a.name.localeCompare(b.name));
    return {
        total, other, busiest, quietest, dead,
        activeChannels: active.length, postableChannels: listed.length,
        newSilent: silent.filter(c => Number(c.createdAt) > windowStart).length,
        hidden: silent.filter(c => c.viewable === false).length,
        partial: trackedSinceMs != null && trackedSinceMs > windowStart,
    };
}

// ── joins, leaves and retention ─────────────────────────────────────────────

/** Monday 00:00 UTC of the week holding `ms`. */
export function weekStartMs(ms) {
    const d = new Date(ms);
    const day = (d.getUTCDay() + 6) % 7;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day);
}
export const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

const SAME_JOIN_MS = 10 * 60_000;

/**
 * joins / leaves: [{ guild_id, user_id, at }] (at: ms, Date or SQL time). The same member's join recorded by two
 * sources a few minutes apart (member_join_history and the audit log) is one join; a ban that also logs a leave is
 * one leave per day.
 * Retention: each member who joined in a week is in that week's cohort once (their first join of the week). They
 * stayed 7 (30) days when no leave of theirs follows the join within 7 (30) days. A cohort only counts for a horizon
 * once every member in it has reached it (known_7d / known_30d = members old enough to judge).
 * @returns {{ daily: Map<guildId, Map<day, {joins, leaves}>>, weekly: Map<guildId, Map<week, {joined, stayed_7d, known_7d, stayed_30d, known_30d}>> }}
 */
export function memberFlow(joins, leaves, { now = Date.now() } = {}) {
    const norm = (rows) => (rows || []).map(r => ({ g: String(r.guild_id), u: String(r.user_id), at: toMs(r.at) }))
        .filter(r => r.g && r.u && Number.isFinite(r.at)).sort((a, b) => a.at - b.at);
    const J = norm(joins);
    const L = norm(leaves);

    // de-duplicate joins: same guild + member within SAME_JOIN_MS
    const lastJoin = new Map();
    const joinEvents = [];
    for (const j of J) {
        const k = `${j.g}:${j.u}`;
        const prev = lastJoin.get(k);
        if (prev != null && j.at - prev < SAME_JOIN_MS) continue;
        lastJoin.set(k, j.at);
        joinEvents.push(j);
    }
    const leavesBy = new Map();
    for (const l of L) {
        const k = `${l.g}:${l.u}`;
        if (!leavesBy.has(k)) leavesBy.set(k, []);
        leavesBy.get(k).push(l.at);
    }

    const daily = new Map();
    const bump = (g, day, field, u) => {
        if (!daily.has(g)) daily.set(g, new Map());
        const m = daily.get(g);
        if (!m.has(day)) m.set(day, { joins: new Set(), leaves: new Set() });
        m.get(day)[field].add(u);
    };
    for (const j of joinEvents) bump(j.g, isoDay(j.at), 'joins', j.u);
    for (const l of L) bump(l.g, isoDay(l.at), 'leaves', l.u);
    for (const m of daily.values()) for (const [d, v] of m) m.set(d, { joins: v.joins.size, leaves: v.leaves.size });

    const weekly = new Map();
    const seenInWeek = new Set();
    for (const j of joinEvents) {
        const w = isoDay(weekStartMs(j.at));
        const key = `${j.g}:${j.u}:${w}`;
        if (seenInWeek.has(key)) continue;
        seenInWeek.add(key);
        if (!weekly.has(j.g)) weekly.set(j.g, new Map());
        const m = weekly.get(j.g);
        if (!m.has(w)) m.set(w, { joined: 0, stayed_7d: 0, known_7d: 0, stayed_30d: 0, known_30d: 0 });
        const c = m.get(w);
        c.joined += 1;
        const ls = leavesBy.get(`${j.g}:${j.u}`) || [];
        const leftWithin = (ms) => ls.some(t => t > j.at && t <= j.at + ms);
        if (j.at + 7 * DAY_MS <= now) { c.known_7d += 1; if (!leftWithin(7 * DAY_MS)) c.stayed_7d += 1; }
        if (j.at + 30 * DAY_MS <= now) { c.known_30d += 1; if (!leftWithin(30 * DAY_MS)) c.stayed_30d += 1; }
    }
    return { daily, weekly };
}

/** Weekly totals of daily join/leave rows ([{ day, joins, leaves }]) for the last `weeks` weeks, oldest first, empty weeks included. */
export function weeklyFlow(dailyRows, { weeks = 26, now = Date.now() } = {}) {
    const end = weekStartMs(now);
    const out = [];
    for (let i = weeks - 1; i >= 0; i--) out.push({ week: isoDay(end - i * WEEK_MS), joins: 0, leaves: 0 });
    const idx = new Map(out.map((w, i) => [w.week, i]));
    for (const r of dailyRows || []) {
        const ms = toMs(typeof r.day === 'string' ? `${r.day.slice(0, 10)}T00:00:00Z` : r.day);
        const i = idx.get(isoDay(weekStartMs(ms)));
        if (i == null) continue;
        out[i].joins += Number(r.joins) || 0;
        out[i].leaves += Number(r.leaves) || 0;
    }
    return out;
}

// ── what happens while a streamer is live ───────────────────────────────────

/**
 * For each streamer a server announces: messages an hour while they are live next to the same time of day when they are
 * not (so an evening that is busy anyway is not put down to the stream), and new members a day on stream days next to
 * other days.
 *
 * streams: [{ username, platform, start, end }] (ms); hours: [{ hour_utc, messages }] (hours without messages left out);
 * flow: [{ day, joins }]; from / to: the window in ms, whole UTC days; sinceMs: when counting began in this server.
 * A streamer on several platforms under one name is one row. Compared only with enough of both: live on 3 days, and for
 * every hour of the day that counts, 3 hours without them.
 * @returns {{ rows: [{ name, platforms, streams, hours, live, usual, joinsLive, joinsUsual }], waiting: number }}
 *   joins* are null when there are not 3 days of each kind; waiting: streamers with streams but too little to compare
 */
export function streamEffect(streams, hours, flow, { from, to, sinceMs = 0, limit = 15 } = {}) {
    const first = Math.ceil(Math.max(from, sinceMs) / HOUR_MS);
    const last = Math.floor(to / HOUR_MS);          // [first, last)
    const messages = new Map((hours || []).map(h => [Math.floor(toMs(h.hour_utc) / HOUR_MS), Number(h.messages) || 0]));
    const joins = new Map((flow || []).map(f => [typeof f.day === 'string' ? f.day.slice(0, 10) : isoDay(toMs(f.day)), Number(f.joins) || 0]));
    const people = new Map();
    for (const s of streams || []) {
        const [start, end] = [toMs(s.start), toMs(s.end)];
        const name = String(s.username || '').trim();
        if (!name || !(end - start >= 10 * 60_000) || end <= first * HOUR_MS || start >= last * HOUR_MS) continue;
        const p = people.get(name.toLowerCase()) || { name, platforms: new Set(), starts: new Set(), minutes: new Map() };
        people.set(name.toLowerCase(), p);
        p.platforms.add(String(s.platform || ''));
        p.starts.add(Math.round(start / (30 * 60_000)));      // the same stream on two platforms starts within minutes
        for (let h = Math.floor(start / HOUR_MS); h * HOUR_MS < end; h++) {
            const share = Math.min(end, (h + 1) * HOUR_MS) - Math.max(start, h * HOUR_MS);
            p.minutes.set(h, Math.max(p.minutes.get(h) || 0, share / 60_000));
        }
    }
    const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0);
    const rows = [];
    let waiting = 0;
    for (const p of people.values()) {
        const live = (h) => (p.minutes.get(h) || 0) >= 30;
        const without = Array.from({ length: 24 }, () => []);
        const liveHours = [];
        for (let h = first; h < last; h++) { if (live(h)) liveHours.push(h); else if (!p.minutes.has(h)) without[h % 24].push(messages.get(h) || 0); }
        const counted = liveHours.filter(h => without[h % 24].length >= 3);
        const liveDays = new Set(liveHours.map(h => Math.floor(h / 24)));
        if (new Set(counted.map(h => Math.floor(h / 24))).size < 3) { waiting++; continue; }
        const onDays = []; const offDays = [];
        for (let d = Math.ceil(first / 24); d < Math.floor(last / 24); d++) (liveDays.has(d) ? onDays : offDays).push(joins.get(isoDay(d * DAY_MS)) || 0);
        const enough = onDays.length >= 3 && offDays.length >= 3;
        rows.push({
            name: p.name, platforms: [...p.platforms].filter(Boolean).sort(), streams: p.starts.size, hours: liveHours.length,
            live: mean(counted.map(h => messages.get(h) || 0)), usual: mean(counted.map(h => mean(without[h % 24]))),
            joinsLive: enough ? mean(onDays) : null, joinsUsual: enough ? mean(offDays) : null,
        });
    }
    rows.sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));
    return { rows: rows.slice(0, limit), waiting };
}

// ── moderation accuracy ─────────────────────────────────────────────────────

/** Actions a detector takes by itself (a review card or a log line is not one). */
export const AUTO_ACTIONS = new Set(['delete', 'deleted', 'mute', 'muted', 'timeout', 'ban', 'banned', 'kick', 'kicked', 'quarantine', 'quarantined']);
const ACTION_NAME = { delete: 'Deleted', deleted: 'Deleted', mute: 'Timed out', muted: 'Timed out', timeout: 'Timed out',
    ban: 'Banned', banned: 'Banned', kick: 'Kicked', kicked: 'Kicked', quarantine: 'Quarantined', quarantined: 'Quarantined' };
export const DETECTOR_NAME = {
    ai_moderation: 'AI moderation', auto_escalation: 'Automatic escalation', 'auto-list': 'Phishing link list',
    'image-genre': 'Scam image scan', 'image-blocklist': 'Blocked image', manual: 'Staff report', commission: 'Commission filter',
    'message-threats': 'Message threats', qr: 'QR code', ocr: 'Text in image',
    name: 'Name filter', avatar: 'Avatar protection', message: 'Message review', nsfw_avatar: 'NSFW avatar', nsfw_image: 'NSFW image',
};
export const detectorName = (k) => DETECTOR_NAME[k] || String(k || 'unknown').replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase());
const SIGNATURE_SIGNAL = /^signature_/;

/**
 * detections: phishing_detections rows of the server, oldest first is not required:
 *   [{ id, source, action_taken, created_at, auto: object|null (evidence.auto_escalation), signals: string[]|null,
 *      band: string|null, key: string|null }]
 *   They should reach back before the window so "first post" can see earlier copies (the route loads 400 days).
 * labels:  ai_mod_labels rows [{ detection_id, detector, label: confirmed|fine|missed, source, created_at }]
 * reviews: name_filter_reviews rows [{ kind, status, found_at, decided_at }] (the review queue)
 * waves:   raid_waves rows [{ created_at, undone_by }] (absent before migration 492)
 * sharedKeys: content keys of confirmed signatures learned in another server
 */
export function modAccuracy({ detections = [], labels = [], reviews = [], waves = [], sharedKeys = new Set(), days = 90, now = Date.now() } = {}) {
    const since = now - days * DAY_MS;
    const inWin = (v) => { const ms = toMs(v); return Number.isFinite(ms) && ms >= since && ms <= now; };
    const labelBy = new Map();
    for (const l of labels) if (l.detection_id != null) labelBy.set(Number(l.detection_id), l.label);

    const det = new Map();
    const getDet = (k) => {
        if (!det.has(k)) det.set(k, { detector: k, name: detectorName(k), detections: 0, auto: 0, undone: 0, confirmed: 0, fine: 0, missed: 0 });
        return det.get(k);
    };
    const actions = new Map();
    const firstSeen = new Map();     // content key -> earliest detection ms
    for (const d of detections) {
        if (!d.key) continue;
        const ms = toMs(d.created_at);
        if (!firstSeen.has(d.key) || ms < firstSeen.get(d.key)) firstSeen.set(d.key, ms);
    }
    const weekly = new Map();
    const wk = (ms) => {
        const w = isoDay(weekStartMs(ms));
        if (!weekly.has(w)) weekly.set(w, { week: w, detections: 0, auto: 0, undone: 0, confirmed: 0, fine: 0 });
        return weekly.get(w);
    };
    let sigFirst = 0;
    let sigFirstShared = 0;
    for (const d of detections) {
        if (!inWin(d.created_at)) continue;
        const ms = toMs(d.created_at);
        const src = d.auto ? 'auto_escalation' : String(d.source || 'unknown');
        const row = getDet(src);
        const w = wk(ms);
        row.detections += 1; w.detections += 1;
        const action = String(d.action_taken || '').toLowerCase();
        const isAuto = d.source !== 'manual' && AUTO_ACTIONS.has(action);
        const lab = labelBy.get(Number(d.id));
        const undone = !!(d.auto && d.auto.undone_by) || (isAuto && lab === 'fine');
        if (isAuto) {
            row.auto += 1; w.auto += 1;
            const name = ACTION_NAME[action];
            actions.set(name, (actions.get(name) || 0) + 1);
            if (undone) { row.undone += 1; w.undone += 1; }
        }
        if (lab === 'confirmed') { row.confirmed += 1; w.confirmed += 1; }
        else if (lab === 'fine') { row.fine += 1; w.fine += 1; }
        else if (lab === 'missed') row.missed += 1;
        const bySignature = (d.signals || []).some(s => SIGNATURE_SIGNAL.test(String(s))) || d.band === 'known';
        if (bySignature && (!d.key || firstSeen.get(d.key) === ms)) {
            sigFirst += 1;
            if (d.key && sharedKeys.has(d.key)) sigFirstShared += 1;
        }
    }
    // Labels on detections outside the loaded rows (a label from a staff ban with no detection row) still count.
    for (const l of labels) {
        if (l.detection_id != null || !inWin(l.created_at)) continue;
        const row = getDet(String(l.detector || 'ai_moderation'));
        if (l.label === 'confirmed') row.confirmed += 1; else if (l.label === 'fine') row.fine += 1; else if (l.label === 'missed') row.missed += 1;
    }
    const rate = (a, b) => (b ? a / b : null);
    const byDetector = [...det.values()].map(r => ({
        ...r,
        reversalRate: rate(r.undone, r.auto),
        precision: rate(r.confirmed, r.confirmed + r.fine),
    })).sort((a, b) => b.detections - a.detections || a.name.localeCompare(b.name));

    const q = { pending: 0, actioned: 0, overturned: 0, cleared: 0, other: 0, byKind: {} };
    for (const r of reviews) {
        if (!inWin(r.found_at)) continue;
        const s = String(r.status);
        const bucket = s === 'pending' ? 'pending' : ['banned', 'kicked', 'actioned'].includes(s) ? 'actioned'
            : s === 'overturned' ? 'overturned' : s === 'safe' ? 'cleared' : 'other';
        q[bucket] += 1;
        const k = detectorName(r.kind);
        q.byKind[k] = (q.byKind[k] || 0) + 1;
    }
    const wv = { total: 0, undone: 0 };
    for (const w of waves) {
        if (!inWin(w.created_at)) continue;
        wv.total += 1;
        if (w.undone_by) wv.undone += 1;
    }

    const sum = (k) => byDetector.reduce((n, r) => n + r[k], 0);
    const totals = { detections: sum('detections'), auto: sum('auto'), undone: sum('undone'), confirmed: sum('confirmed'), fine: sum('fine') };
    totals.reversalRate = rate(totals.undone, totals.auto);
    totals.precision = rate(totals.confirmed, totals.confirmed + totals.fine);

    // Weekly trend, oldest first, every week of the window (empty ones too).
    const trend = [];
    for (let t = weekStartMs(since); t <= now; t += WEEK_MS) {
        const w = isoDay(t);
        trend.push(weekly.get(w) || { week: w, detections: 0, auto: 0, undone: 0, confirmed: 0, fine: 0 });
    }
    return {
        days, totals, byDetector,
        actions: [...actions.entries()].map(([action, n]) => ({ action, n })).sort((a, b) => b.n - a.n || a.action.localeCompare(b.action)),
        signatureFirstPost: { total: sigFirst, shared: sigFirstShared },
        reviewQueue: q, raidWaves: wv, trend,
    };
}

// ── go-live speed ───────────────────────────────────────────────────────────

/**
 * p95 thresholds over 30 minutes, per platform (ms). Twitch and Kick are pushed to us (EventSub, Kick webhook), so a
 * normal post is 10-20 s after the stream starts; YouTube, TikTok and Rumble are polled, so minutes are normal.
 */
export const GO_LIVE_P95_THRESHOLD_MS = Object.freeze({
    twitch: 120_000, kick: 180_000, youtube: 900_000, tiktok: 900_000, rumble: 600_000, default: 600_000,
});
export const GO_LIVE_MIN_SAMPLES = 3;
/** Stream starts older than this when we post (a new subscription, the bot was away) are not detection latency. */
export const BACKLOG_MS = 6 * HOUR_MS;

/** Nearest-rank percentile, the same as core/feeds/latency-ledger.js percentile(). */
export function percentile(values, p) {
    const v = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!v.length) return null;
    return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
}

/**
 * rows: [{ platform, total_ms }] -> [{ platform, n, p50, p95, max, threshold, over }] sorted by platform.
 * Backlog rows (over BACKLOG_MS) and rows without a start time are left out. `over` needs minSamples posts, so one
 * slow stream in a quiet half hour does not page anyone.
 */
export function goLiveSpeed(rows, { thresholds = GO_LIVE_P95_THRESHOLD_MS, minSamples = GO_LIVE_MIN_SAMPLES } = {}) {
    const by = new Map();
    for (const r of rows || []) {
        const v = r.total_ms == null ? NaN : Number(r.total_ms);
        if (!Number.isFinite(v) || v < 0 || v > BACKLOG_MS) continue;
        const p = String(r.platform || 'unknown');
        if (!by.has(p)) by.set(p, []);
        by.get(p).push(v);
    }
    return [...by.entries()].map(([platform, v]) => {
        const threshold = thresholds[platform] ?? thresholds.default;
        const p95 = percentile(v, 95);
        return { platform, n: v.length, p50: percentile(v, 50), p95, max: Math.max(...v), threshold, over: v.length >= minSamples && p95 > threshold };
    }).sort((a, b) => a.platform.localeCompare(b.platform));
}

// ── write volume ────────────────────────────────────────────────────────────

/** rows: [{ guild_id, log_rows, log_bytes, revision_rows, revision_bytes }] (any number per guild) -> top `n` by bytes. */
export function topWriters(rows, { n = 20, names = new Map() } = {}) {
    const by = new Map();
    for (const r of rows || []) {
        const g = String(r.guild_id);
        if (!by.has(g)) by.set(g, { guild_id: g, name: names.get(g) || null, log_rows: 0, log_bytes: 0, revision_rows: 0, revision_bytes: 0 });
        const t = by.get(g);
        for (const k of ['log_rows', 'log_bytes', 'revision_rows', 'revision_bytes']) t[k] += Number(r[k]) || 0;
    }
    const all = [...by.values()].map(t => ({ ...t, rows: t.log_rows + t.revision_rows, bytes: t.log_bytes + t.revision_bytes }));
    const totalBytes = all.reduce((s, t) => s + t.bytes, 0);
    return {
        totalBytes, totalRows: all.reduce((s, t) => s + t.rows, 0), servers: all.length,
        top: all.sort((a, b) => b.bytes - a.bytes || b.rows - a.rows || a.guild_id.localeCompare(b.guild_id)).slice(0, n)
            .map(t => ({ ...t, share: totalBytes ? t.bytes / totalBytes : 0 })),
    };
}

export const fmtBytes = (b) => {
    const n = Number(b) || 0;
    if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${n} B`;
};
