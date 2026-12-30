/*
 * Stream bot: this stream's numbers for Studio Web's Live page (StreamElements / Streamlabs "session data": new followers,
 * subs, Bits, tips and the top supporters since the stream went live). Pure: the route reads the events with the overlay
 * store's eventsSince() (the same read the credits and labels widgets use) and hands them here. stream-numbers.js makes the
 * values {session.*} from them.
 *
 *   streamsOf(marks, { now })     → [{ start, end, live }], oldest first: what one stream is, for every page and value. It covers all
 *                                 linked channels: it begins when the first goes live and ends when the last is offline. Back within
 *                                 STREAM_BREAK_MS is the same stream (a lost connection, OBS started again)
 *   SESSION_TYPES                 the event types that count
 *   summarise(events, { since, alone })  → { since, counts, tips[], top, youtube }
 *     counts   followers, subs (new, resubs and gifted ones), gifted, bits (cheers and power-ups), raids, raiders (viewers
 *              brought), redemptions, kicks, members (YouTube memberships)
 *     tips     the money received, per currency, biggest first. Tracked only: CertiFried never takes or holds money; these
 *              come from the streamer's own tip services' events.
 *     top      tipper (in the biggest currency), cheerer (Bits), gifter (gifted subs and memberships); null when nobody
 *     youtube  { followers, members (new and gifted), tips[] } or null: YouTube's part, which is in no number above (youtube/policy.js).
 *              alone: YouTube is the only platform linked, so its part is in counts and tips as before
 * Test events never reach here (eventsSince skips them). Tested in tests/studio-web-live-api.test.js.
 */

export const STREAM_MARKS = Object.freeze(['stream.online', 'stream.offline']);
export const STREAM_BREAK_MS = 10 * 60_000;
/** Twitch ends a broadcast after 48 hours: a channel that went live longer ago has lost its "offline". */
export const STREAM_MAX_MS = 48 * 3600_000;

/** marks: stream.online and stream.offline events { type, platform, channelId, at }. end: null while live, or when it was never told. */
export function streamsOf(marks = [], { now = Date.now() } = {}) {
    const out = [];
    const live = new Map();   // channel → when it went live
    const forget = (t) => { for (const [ch, at] of live) if (t - at > STREAM_MAX_MS) live.delete(ch); };
    const sorted = (Array.isArray(marks) ? marks : []).filter((m) => m && STREAM_MARKS.includes(m.type))
        .map((m) => ({ on: m.type === 'stream.online', ch: `${m.platform || ''}:${m.channelId ?? ''}`, at: new Date(m.at).getTime() })).filter((m) => Number.isFinite(m.at)).sort((a, b) => a.at - b.at);
    for (const m of sorted) {
        forget(m.at);
        const last = out[out.length - 1];
        if (!m.on) { if (live.delete(m.ch) && !live.size) last.end = m.at; continue; }
        live.delete(m.ch);   // live twice in a row: the offline in between was never told
        if (live.size || (last?.end != null && m.at - last.end < STREAM_BREAK_MS)) last.end = null;
        else {
            if (last && last.end == null) last.end = m.at;
            out.push({ start: m.at, end: null });
        }
        live.set(m.ch, m.at);
    }
    forget(now);
    return out.map((s, i) => ({ ...s, live: i === out.length - 1 && live.size > 0 }));
}

export const SESSION_TYPES = Object.freeze(['follow', 'sub', 'resub', 'gift_sub', 'cheer', 'bits.used', 'tip', 'raid', 'redemption', 'kicks.gifted', 'membership']);

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const nameOf = (e) => String(e?.name || e?.login || '').slice(0, 60) || null;

function topOf(map) {
    let best = null;
    for (const [name, value] of map) if (name && (!best || value > best.value)) best = { name, value };
    return best;
}

export function summarise(events = [], { since = null, alone = false } = {}) {
    const counts = { followers: 0, subs: 0, gifted: 0, bits: 0, raids: 0, raiders: 0, redemptions: 0, kicks: 0, members: 0 };
    const money = new Map();     // currency -> total
    const beside = { followers: 0, members: 0, money: new Map() };
    // A name on YouTube is another person than the same name elsewhere: their gifts are not added up either.
    const person = (e, who) => (who && e.platform === 'youtube' ? `${who}\n` : who);
    const tippers = new Map();   // currency -> Map(name -> total)
    const cheerers = new Map();
    const gifters = new Map();
    for (const e of Array.isArray(events) ? events : []) {
        if (!e || typeof e !== 'object') continue;
        const amt = num(e.amount);
        const m = e.metadata || {};
        const who = e.bot ? null : person(e, nameOf(e));   // a bot counts in the numbers, and is nobody's top supporter
        const apart = e.platform === 'youtube' && !alone;
        switch (e.type) {
            case 'follow': (apart ? beside : counts).followers++; break;
            case 'sub': if (!m.isGift) counts.subs++; break;   // gifted ones are counted from the gift event
            case 'resub': counts.subs++; break;
            case 'gift_sub': {
                const n = Math.max(1, Math.round(amt || num(m.count) || 1));
                if (apart) beside.members += n; else { counts.subs += n; counts.gifted += n; }
                if (who) gifters.set(who, (gifters.get(who) || 0) + n);
                break;
            }
            case 'cheer':
            case 'bits.used':
                if (e.type === 'bits.used' && m.kind === 'cheer') break;   // a cheer arrives as 'cheer' too
                counts.bits += Math.max(0, amt);
                if (who && amt > 0) cheerers.set(who, (cheerers.get(who) || 0) + amt);
                break;
            case 'tip': {
                if (amt <= 0 || m.kind === 'jewels') break;   // Jewels are not money
                const cur = /^[A-Z]{3}$/.test(String(e.currency || '')) ? String(e.currency) : '';
                const into = apart ? beside.money : money;
                into.set(cur, (into.get(cur) || 0) + amt);
                if (!tippers.has(cur)) tippers.set(cur, new Map());
                if (who) tippers.get(cur).set(who, (tippers.get(cur).get(who) || 0) + amt);
                break;
            }
            case 'raid': counts.raids++; counts.raiders += Math.max(0, Math.round(amt || num(m.viewers))); break;
            case 'redemption': counts.redemptions++; break;
            case 'kicks.gifted': counts.kicks += Math.max(0, amt); break;
            case 'membership':
                if ((e.platform || 'youtube') !== 'youtube' || m.kind === 'gift' || m.kind === 'milestone') break;   // a tip service's memberships are not YouTube's
                counts.members++;
                if (apart) beside.members++;
                break;
            default: break;
        }
    }
    const round = (n) => Math.round(n * 100) / 100;
    const listOf = (map) => [...map.entries()].map(([currency, total]) => ({ currency, total: round(total) })).sort((a, b) => b.total - a.total);
    const tips = listOf(money), superChats = listOf(beside.money);
    const main = (tips[0] || superChats[0])?.currency;
    const t = main !== undefined ? topOf(tippers.get(main) || new Map()) : null;
    const c = topOf(cheerers);
    const g = topOf(gifters);
    const ranked = (map, n) => [...map.entries()].filter(([name]) => name).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n).map(([name, v]) => [name.trimEnd(), v]);
    return {
        since: since ? new Date(since).toISOString() : null,
        counts: { ...counts, bits: Math.round(counts.bits), kicks: Math.round(counts.kicks) },
        tips,
        top: {
            tipper: t ? { name: t.name.trimEnd(), amount: round(t.value), currency: main } : null,
            cheerer: c ? { name: c.name, bits: Math.round(c.value) } : null,
            gifter: g ? { name: g.name.trimEnd(), count: g.value } : null,
        },
        youtube: beside.followers || beside.members || superChats.length ? { followers: beside.followers, members: beside.members, tips: superChats } : null,
        // Studio Web stats (2026-11-22): the top ten of each, tips in the biggest currency
        leaders: {
            tippers: main !== undefined ? ranked(tippers.get(main) || new Map(), LEADERS).map(([name, v]) => ({ name, amount: round(v), currency: main })) : [],
            cheerers: ranked(cheerers, LEADERS).map(([name, v]) => ({ name, bits: Math.round(v) })),
            gifters: ranked(gifters, LEADERS).map(([name, v]) => ({ name, count: v })),
        },
    };
}
const LEADERS = 10;

/** 'YYYY-MM-DD' of a time in a time zone (UTC when the zone is unknown). */
export function dayOf(at, timeZone = 'UTC') {
    const d = new Date(at);
    if (Number.isNaN(d.getTime())) return null;
    try { return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); } catch { return d.toISOString().slice(0, 10); }
}

/**
 * The counts per day from `since` to `until` (every day present, oldest first): { day, followers, subs, bits, tips } with
 * tips in `currency` (the range's biggest); youtube: { followers, members, tips } of that day, when there is any. Used by Studio Web's Stats page chart. Days are in `timeZone`.
 */
export function daily(events = [], { since, until = new Date(), timeZone = 'UTC', currency = '', alone = false } = {}) {
    const days = [];
    const start = new Date(since);
    if (Number.isNaN(start.getTime())) return [];
    const seen = new Set();
    const end = new Date(until).getTime();
    const add = (t) => { const k = dayOf(t, timeZone); if (k && !seen.has(k)) { seen.add(k); days.push(k); } };
    for (let t = start.getTime(); t <= end && days.length <= 400; t += 3_600_000) add(t);
    if (days.length <= 400) add(end);
    const by = new Map(days.map((d) => [d, []]));
    for (const e of Array.isArray(events) ? events : []) { const k = e && dayOf(e.at, timeZone); if (k && by.has(k)) by.get(k).push(e); }
    return days.map((day) => {
        const s = summarise(by.get(day), { alone });
        const inCurrency = (tips) => tips.find((x) => x.currency === currency)?.total || 0;
        return { day, followers: s.counts.followers, subs: s.counts.subs, bits: s.counts.bits, tips: inCurrency(s.tips),
            ...(s.youtube ? { youtube: { followers: s.youtube.followers, members: s.youtube.members, tips: inCurrency(s.youtube.tips) } } : {}) };
    });
}

/**
 * The streams in a range from their stream.online and stream.offline events (`marks`), newest first, each with its own
 * summary: { start, end (null: still live or no offline seen), counts, tips, top }. A stream with no offline ends where the
 * next one starts. At most 50.
 */
export function streamsFrom(marks = [], events = [], { now = Date.now(), alone = false } = {}) {
    const streams = streamsOf(marks, { now });
    const list = (Array.isArray(events) ? events : []).map((e) => ({ e, t: new Date(e?.at).getTime() })).filter((x) => Number.isFinite(x.t));
    return streams.slice(-50).reverse().map((s) => {
        const until = s.end ?? now;
        const sum = summarise(list.filter((x) => x.t >= s.start && x.t <= until).map((x) => x.e), { since: s.start, alone });
        return { start: new Date(s.start).toISOString(), end: s.end == null ? null : new Date(s.end).toISOString(), counts: sum.counts, tips: sum.tips, top: sum.top, youtube: sum.youtube };
    });
}

export default { SESSION_TYPES, streamsOf, summarise, daily, streamsFrom, dayOf };
