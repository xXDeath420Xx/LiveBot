/*
 * Stream bot wave 4b: the Leaderboard overlay's data (parity W31: StreamElements / Streamlabs leaderboards, Streamer.bot
 * points leaderboard). The overlay type and its settings are in overlays/types-wave4b.js; the page draws it in
 * public/js/stream-bot-overlay-ext.js.
 *
 *   periodStart(period, now, timeZone, streamStart)   when a board's period began: null (all time), the stream start, Monday
 *                                                      00:00 or the 1st 00:00 in the time zone (the weekly or monthly reset)
 *   formatValue(metric, value, { currency, points })  "1,250 points", "12 h 5 m", "5,000 Bits", "$45.00" …
 *   createLeaderboardData({ db, prefix, store, now, excludeLogins })
 *     board(profileId, metric, cfg) → { metric, label, period, rows: [{ place, name, platform, value, display }], note }
 *     boards(overlay) → [board]                         every ticked board of a Leaderboard overlay (cached 15 s)
 *   leaderboardPlugin({ data, now, setTimer })          the overlay service plugin (service.use): first state, a refresh at
 *                                                      most every 10 s after a relevant event and every 60 s while open, Test
 *
 * Owner rules: Twitch and Kick only (tips also from the tip services); YouTube rows and events never rank, and nothing earns
 * anything here: it only reads. The broadcaster's own bot accounts (TWITCH_BOT_USERNAME …) and the logins in "hide" are left out.
 * Messages over a period need "Keep chat" on (the event log holds chat only then); otherwise the board shows all-time messages
 * from the viewer records and says so.
 * Tested in tests/stream-bot-wave4b.test.js.
 */
import { LB_METRICS, LB_METRIC_LABEL, LB_ALL_TIME_ONLY, LB_PERIOD_LABEL } from '../overlays/types-wave4b.js';

const TIP_PLATFORMS = Object.freeze(['streamelements', 'streamlabs', 'kofi', 'bmac', 'throne', 'fourthwall', 'tipeee', 'patreon', 'shopify', 'donordrive']);
const RELEVANT = new Set(['cheer', 'bits.used', 'kicks.gifted', 'tip', 'gift_sub', 'chat', 'stream.online']);
const SYMBOL = Object.freeze({ USD: '$', CAD: 'CA$', AUD: 'A$', NZD: 'NZ$', EUR: '€', GBP: '£', JPY: '¥', BRL: 'R$', INR: '₹', KRW: '₩', MXN: 'MX$' });
export const LB_CACHE_MS = 15_000;
export const LB_REFRESH = Object.freeze({ afterEventMs: 10_000, openMs: 60_000 });

/** Wall clock parts of an instant in a time zone ('' or unknown: UTC). */
function parts(ms, timeZone) {
    let f;
    try { f = new Intl.DateTimeFormat('en-GB', { timeZone: timeZone || 'UTC', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' }); }
    catch { f = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' }); }
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
    const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday);
    return { y: Number(o.year), m: Number(o.month), d: Number(o.day), H: Number(o.hour) % 24, M: Number(o.minute), S: Number(o.second), dow };
}
/** The instant a local date's midnight falls on in a time zone (DST-safe: the offset is read at that time). */
function localMidnight(y, m, d, timeZone) {
    let guess = Date.UTC(y, m - 1, d);
    for (let i = 0; i < 2; i++) {
        const p = parts(guess, timeZone);
        const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.H, p.M, p.S);
        guess += Date.UTC(y, m - 1, d) - asUtc;
    }
    return guess;
}

export function periodStart(period, now = Date.now(), timeZone = '', streamStart = null) {
    if (period === 'stream') return streamStart ? new Date(streamStart) : new Date(now - 12 * 3600_000);
    if (period !== 'week' && period !== 'month') return null;
    const p = parts(now, timeZone);
    if (period === 'month') return new Date(localMidnight(p.y, p.m, 1, timeZone));
    const back = (p.dow + 6) % 7;   // days since Monday
    const day = new Date(Date.UTC(p.y, p.m - 1, p.d) - back * 86_400_000);
    return new Date(localMidnight(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), timeZone));
}

const fmtInt = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
export function formatValue(metric, value, { currency = '', points = 'points' } = {}) {
    const v = Number(value) || 0;
    switch (metric) {
        case 'points': return `${fmtInt(v)} ${points}`;
        case 'watch': { const h = Math.floor(v / 60); const m = Math.round(v % 60); return h ? `${h.toLocaleString('en-US')} h ${m} m` : `${m} m`; }
        case 'messages': return `${fmtInt(v)} message${Math.round(v) === 1 ? '' : 's'}`;
        case 'bits': return `${fmtInt(v)} Bits`;
        case 'kicks': return `${fmtInt(v)} Kicks`;
        case 'gifts': return `${fmtInt(v)} gift${Math.round(v) === 1 ? '' : 's'}`;
        case 'tips': {
            const amt = v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
            return SYMBOL[currency] ? `${SYMBOL[currency]}${amt}` : `${amt}${currency ? ` ${currency}` : ''}`;
        }
        default: return fmtInt(v);
    }
}

export function createLeaderboardData({ db, prefix = 'stream_bot_', store = null, now = () => Date.now(), excludeLogins = null, viewerSettings = null } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = (n) => `\`${prefix}${n}\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const cache = new Map();   // 'pid|metric|cfgsig' -> { at, board }
    const bots = () => (excludeLogins ? excludeLogins() : [process.env.TWITCH_BOT_USERNAME, process.env.TWITCH_USERNAME]).filter(Boolean).map((s) => String(s).toLowerCase());

    function hidden(cfg) {
        return [...new Set([...bots(), ...String(cfg.hide || '').split(/[\s,]+/).filter(Boolean)])].slice(0, 200);
    }
    const notIn = (col, list) => (list.length ? ` AND (${col} IS NULL OR LOWER(${col}) NOT IN (${list.map(() => '?').join(', ')}))` : '');

    /** Points, watch time and all-time messages: the viewer records, a person's linked accounts added up. */
    async function fromViewers(pid, metric, cfg, n) {
        const hide = hidden(cfg);
        const col = metric === 'watch' ? 'SUM(v.watch_minutes)' : metric === 'messages' ? 'SUM(v.messages)' : 'SUM(CASE WHEN v.person_id IS NULL THEN v.points ELSE 0 END)';
        const rows = await q(`SELECT COALESCE(v.person_id, v.id) AS pid, ${col} AS value FROM ${T('viewers')} v
            WHERE v.profile_id = ? AND v.platform IN ('twitch', 'kick')${notIn('v.login', hide)}
            GROUP BY pid HAVING value > 0 ORDER BY value DESC, pid ASC LIMIT ${n}`, [pid, ...hide]);
        if (!rows.length) return [];
        const names = new Map((await q(`SELECT id, platform, login, display_name FROM ${T('viewers')} WHERE profile_id = ? AND id IN (${rows.map(() => '?').join(', ')})`,
            [pid, ...rows.map((r) => r.pid)])).map((r) => [Number(r.id), r]));
        return rows.map((r) => { const p = names.get(Number(r.pid)) || {}; return { name: p.display_name || p.login || 'viewer', platform: p.platform || null, value: Number(r.value) || 0 }; });
    }

    /** Bits, Kicks, tips, gifts and messages over a period: the event log (test events never count). */
    async function fromEvents(pid, metric, cfg, since, n) {
        const hide = hidden(cfg);
        const params = [pid];
        let where;
        let value = 'SUM(e.amount)';
        let currency = '';
        if (metric === 'bits') where = `e.platform = 'twitch' AND (e.type = 'cheer' OR (e.type = 'bits.used' AND COALESCE(JSON_VALUE(e.metadata, '$.kind'), '') <> 'cheer'))`;
        else if (metric === 'kicks') where = `e.platform = 'kick' AND e.type = 'kicks.gifted'`;
        else if (metric === 'gifts') { where = `e.platform IN ('twitch', 'kick') AND e.type = 'gift_sub'`; value = `SUM(COALESCE(CAST(JSON_VALUE(e.metadata, '$.count') AS DECIMAL(12,2)), e.amount, 1))`; }
        else if (metric === 'messages') { where = `e.platform IN ('twitch', 'kick') AND e.type = 'chat'`; value = 'COUNT(*)'; }
        else if (metric === 'tips') {
            where = `e.type = 'tip' AND e.platform IN (${TIP_PLATFORMS.map(() => '?').join(', ')})`;
            params.push(...TIP_PLATFORMS);
            currency = cfg.currency || '';
            if (!currency) {
                const top = await q(`SELECT UPPER(e.currency) AS c, COUNT(*) AS n FROM ${T('events')} e WHERE e.profile_id = ? AND ${where} AND e.is_test = 0 AND e.currency IS NOT NULL${since ? ' AND e.occurred_at >= ?' : ''}
                    GROUP BY c ORDER BY n DESC LIMIT 1`, [...params, ...(since ? [since] : [])]);
                currency = top[0]?.c && /^[A-Z]{3}$/.test(top[0].c) ? top[0].c : '';
            }
            if (currency) { where += ' AND UPPER(e.currency) = ?'; params.push(currency); }
        } else return { rows: [], currency };
        if (since) { where += ' AND e.occurred_at >= ?'; params.push(since); }
        const rows = await q(`SELECT e.platform, COALESCE(e.actor_id, LOWER(e.actor_name)) AS who, MAX(e.actor_name) AS name, ${value} AS value
            FROM ${T('events')} e WHERE e.profile_id = ? AND ${where} AND e.is_test = 0 AND e.actor_name IS NOT NULL AND LOWER(e.actor_name) NOT IN ('anonymous', 'an anonymous gifter')${notIn('e.actor_login', hide)}
            GROUP BY e.platform, who HAVING value > 0 ORDER BY value DESC LIMIT ${n}`, [...params, ...hide]);
        return { rows: rows.map((r) => ({ name: String(r.name || 'viewer').slice(0, 40), platform: r.platform, value: Number(r.value) || 0 })), currency };
    }

    async function streamStartOf(pid) {
        const rows = await q(`SELECT occurred_at FROM ${T('events')} WHERE profile_id = ? AND type = 'stream.online' AND is_test = 0 AND occurred_at >= ? ORDER BY occurred_at DESC, id DESC LIMIT 1`,
            [pid, new Date(now() - 36 * 3600_000)]).catch(() => []);
        return rows[0]?.occurred_at || null;
    }

    async function board(pid, metric, cfg) {
        const n = Math.min(20, Math.max(1, Math.round(Number(cfg.count) || 5)));
        const allTime = LB_ALL_TIME_ONLY.includes(metric);
        const period = allTime ? 'all' : cfg.period;
        let note = null;
        let rows;
        let currency = '';
        const profile = store?.getProfile ? await store.getProfile(pid).catch(() => null) : null;
        const pointsName = (viewerSettings ? viewerSettings(profile) : null)?.currency || 'points';
        if (allTime || (metric === 'messages' && period === 'all')) rows = await fromViewers(pid, metric, cfg, n);
        else if (metric === 'messages' && !profile?.storeChat) {
            rows = await fromViewers(pid, metric, cfg, n);
            note = 'All time: turn on Keep chat to count messages per week or month.';
        } else {
            const since = periodStart(period, now(), cfg.timeZone, period === 'stream' ? await streamStartOf(pid) : null);
            const r = await fromEvents(pid, metric, cfg, since, n);
            rows = r.rows;
            currency = r.currency;
        }
        return {
            metric, label: (LB_METRIC_LABEL[metric] || metric).replace(/ \((all time|Twitch|Kick|Twitch and Kick|your tip services|messages)\)$/, ''),
            period: allTime || note ? LB_PERIOD_LABEL.all : LB_PERIOD_LABEL[period], currency,
            rows: rows.map((r, i) => ({ place: i + 1, name: r.name, platform: r.platform, value: r.value, display: formatValue(metric, r.value, { currency, points: pointsName }) })),
            note,
        };
    }

    async function boards(o) {
        const cfg = o.config || {};
        const sig = JSON.stringify([cfg.metrics, cfg.period, cfg.timeZone, cfg.count, cfg.hide, cfg.currency]);
        const out = [];
        for (const metric of (cfg.metrics || []).filter((m) => LB_METRICS.includes(m))) {
            const k = `${o.profileId}|${metric}|${sig}`;
            const hit = cache.get(k);
            if (hit && now() - hit.at < LB_CACHE_MS) { out.push(hit.board); continue; }
            let b;
            try { b = await board(o.profileId, metric, cfg); } catch (err) { b = { metric, label: LB_METRIC_LABEL[metric] || metric, period: '', rows: [], note: 'Not available right now.', error: err?.message }; }
            if (cache.size > 2000) cache.clear();
            cache.set(k, { at: now(), board: b });
            out.push(b);
        }
        return out;
    }

    return { board, boards, stale(pid) { for (const k of cache.keys()) if (k.startsWith(`${pid}|`)) cache.delete(k); }, _cache: cache };
}

/** Invented boards for the Test button (nothing read or stored). */
export function sampleBoards(cfg = {}) {
    const names = ['MapleFan_88', 'BrambleByte_Live', 'Pipsqueak', 'Juniper', 'NightOwlNora', 'TealTurtle', 'QuietQuokka', 'PixelPenny', 'OakAndAsh', 'LanternLou'];
    const base = { points: 12500, watch: 2400, messages: 900, bits: 5000, kicks: 2500, tips: 75, gifts: 25 };
    return (cfg.metrics || ['points']).map((metric) => ({
        metric, label: (LB_METRIC_LABEL[metric] || metric).replace(/ \(.*\)$/, ''), period: LB_ALL_TIME_ONLY.includes(metric) ? LB_PERIOD_LABEL.all : LB_PERIOD_LABEL[cfg.period] || '', test: true,
        rows: names.slice(0, Math.min(20, Number(cfg.count) || 5)).map((name, i) => {
            const value = Math.round((base[metric] || 100) / (i + 1));
            return { place: i + 1, name, platform: i % 3 === 2 ? 'kick' : 'twitch', value, display: formatValue(metric, value, { currency: cfg.currency || 'USD' }) };
        }),
        note: null,
    }));
}

export function leaderboardPlugin({ data, now = () => Date.now(), setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimer = (t) => clearTimeout(t) } = {}) {
    const pending = new Map();           // pid -> timer
    const lastRefresh = new Map();       // overlayId -> ms
    let svc = null;                      // { forProfile(pid), all(), sendAll(entry, event, data) } from service.use()

    async function refresh(list) {
        for (const e of list) {
            if (e.overlay.type !== 'leaderboard' || !e.clients.size) continue;
            lastRefresh.set(e.overlay.id, now());
            try { svc.sendAll(e, 'ext', { boards: await data.boards(e.overlay) }); } catch { /* next time */ }
        }
    }
    return {
        types: ['leaderboard'],
        bind(service) { svc = service; },
        async initialState(o) { lastRefresh.set(o.id, now()); return { boards: await data.boards(o) }; },
        test(o) { return { boards: sampleBoards(o.config), test: true }; },
        stale(pid) { data.stale(pid); },
        /** A relevant event: refresh this profile's open boards once the dust settles (at most every 10 s). */
        onEvent(pid, ev) {
            if (!svc || !ev || ev.test || !RELEVANT.has(ev.type) || pending.has(pid)) return;
            if (!svc.forProfile(pid).some((e) => e.overlay.type === 'leaderboard')) return;
            pending.set(pid, setTimer(() => { pending.delete(pid); data.stale(pid); refresh(svc.forProfile(pid)).catch(() => {}); }, LB_REFRESH.afterEventMs));
        },
        /** The service's 5-second tick: open boards refresh every minute (points and watch time change without events). */
        tick() {
            if (!svc) return;
            const due = svc.all().filter((e) => e.overlay.type === 'leaderboard' && e.clients.size && now() - (lastRefresh.get(e.overlay.id) || 0) >= LB_REFRESH.openMs);
            if (due.length) { for (const e of due) data.stale(e.overlay.profileId); refresh(due).catch(() => {}); }
        },
        stop() { for (const t of pending.values()) clearTimer(t); pending.clear(); },
    };
}

export default { periodStart, formatValue, createLeaderboardData, sampleBoards, leaderboardPlugin, LB_CACHE_MS, LB_REFRESH };
