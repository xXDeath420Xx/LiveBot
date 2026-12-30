/*
 * Variable pack 2 (Wave H, gap #46). Channel bot command replies ({{name}} syntax, services/certifried-bot/template-processor.js)
 * get these on top of the old ones; stream bot automations get the ones that make sense there ({name} syntax, registered with
 * core/stream-bot/render.js registerTemplateVars by registerVars2()).
 *
 *   {{math:2*(3+4)}}        arithmetic: numbers, + - * / % ^ and brackets (after the other variables are filled in, so
 *                           {{math:{{channel_tokes}}*2}} works). Nothing else is evaluated.
 *   {{random:1-100}}        a whole number in the range            {{pick:yes|no|maybe}}  one of the phrases
 *   {{chatter}}             a random viewer who chatted in the last 15 minutes (never the streamer)
 *   {{chatters}}            how many people chatted in the last 10 minutes
 *   {{followed_on}}         the date the viewer followed (Twitch; the streamer's grant, moderator:read:followers)
 *   {{created_on}}          the date the viewer's Twitch account was made (app token)
 *   {{games}}               this stream's categories with the time in each (Twitch: the analytics category samples)
 *   {{downtime}}            how long since the last stream ended ("live now" while live)
 *   {{command:name}}        another of the channel's own commands, its reply filled in (one level deep)
 *   {{emotes}}              the channel's own emotes (Twitch)
 *   {{youtube_latest}}      the newest upload of the streamer's linked YouTube channel (its public RSS feed: no quota)
 *   {{lastfm}}              what the streamer is playing on Last.fm (their own verified Last.fm link)
 *   {{charity}}             the Twitch charity campaign's progress (channel:read:charity)
 *   {{queue}}               the viewer's place in the channel point reward queue (rewards CertiFried manages; Twitch)
 *   {{session:followers}}   a number of this stream (core/stream-bot/stream-numbers.js SESSION_VARS: followers, subs, bits, summary …)
 * Automations: {math …} is not added there (steps and counters cover it); the rest are {stream.downtime}, {stream.games},
 * {youtube.latest}, {lastfm.track}, {charity.progress}, {user.followed_on}, {user.created_on}, {chatters.count}.
 *
 * Only tokens present in the text are looked up; each lookup is cached briefly and fails to a short plain note, never an error.
 * A missing Twitch scope says "(reconnect Twitch on CertiFried to show this)". Tested in tests/wave-h-vars.test.js.
 */
import { LASTFM_WORKS } from '../../core/lastfm-status.js';

export const VARS2 = Object.freeze([
    ['math:2*(3+4)', 'Arithmetic: numbers, + - * / % ^ and brackets'],
    ['random:1-100', 'A whole number in the range'],
    ['pick:yes|no|maybe', 'One of the phrases at random'],
    ['chatter', 'A random viewer who chatted in the last 15 minutes'],
    ['chatters', 'How many people chatted in the last 10 minutes'],
    ['followed_on', 'The date the viewer followed (Twitch)'],
    ['created_on', 'The date the viewer\'s Twitch account was made'],
    ['games', 'This stream\'s categories with the time in each (Twitch)'],
    ['downtime', 'How long since the last stream ended'],
    ['command:name', 'Another of your commands, its reply filled in'],
    ['emotes', 'Your channel\'s own emotes (Twitch)'],
    ['youtube_latest', 'Your newest YouTube upload'],
    ...(LASTFM_WORKS ? [['lastfm', 'What you are playing on Last.fm (your verified Last.fm link)']] : []),
    ['charity', 'Your Twitch charity campaign\'s progress'],
    ['queue', 'The viewer\'s place in the channel point reward queue (Twitch)'],
    ['session:followers', 'This stream\'s numbers: followers, subs, gifted, members, bits, tips, kicks, raids, raiders, viewers.max, viewers.avg, length, newchatters, or summary for all in one line'],
]);
export const RECONNECT_NOTE = '(reconnect Twitch on CertiFried to show this)';
const ASYNC_NAMES = new Set(['chatter', 'chatters', 'followed_on', 'created_on', 'games', 'downtime', 'command', 'emotes', 'youtube_latest', 'lastfm', 'charity', 'queue', 'session']);
const TOKEN = /\{\{([a-z_]+)(?::([^{}]{0,200}))?\}\}/gi;

// ── pure parts ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Safe arithmetic: a tiny recursive-descent parser. → number or null. */
export function evalMath(src) {
    const s = String(src || '').replace(/\s+/g, '');
    if (!s || s.length > 100 || !/^[0-9.+\-*/%^()]+$/.test(s)) return null;
    let i = 0;
    const peek = () => s[i];
    function num() {
        const m = s.slice(i).match(/^\d+(\.\d+)?|^\.\d+/);
        if (!m) throw new Error('number');
        i += m[0].length;
        return Number(m[0]);
    }
    function atom() {
        if (peek() === '(') { i++; const v = expr(); if (peek() !== ')') throw new Error(')'); i++; return v; }
        if (peek() === '-') { i++; return -atom(); }
        if (peek() === '+') { i++; return atom(); }
        return num();
    }
    function power() { const b = atom(); if (peek() === '^') { i++; return b ** power(); } return b; }
    function term() {
        let v = power();
        while (['*', '/', '%'].includes(peek())) {
            const op = s[i++]; const r = power();
            if ((op === '/' || op === '%') && r === 0) throw new Error('div0');
            v = op === '*' ? v * r : op === '/' ? v / r : v % r;
        }
        return v;
    }
    function expr() { let v = term(); while (['+', '-'].includes(peek())) { const op = s[i++]; const r = term(); v = op === '+' ? v + r : v - r; } return v; }
    try {
        const v = expr();
        if (i !== s.length || !Number.isFinite(v) || Math.abs(v) > 1e15) return null;
        return Math.round(v * 1e6) / 1e6;
    } catch { return null; }
}

export function randomIn(arg, rng = Math.random) {
    const m = String(arg || '').match(/^\s*(-?\d{1,9})\s*-\s*(-?\d{1,9})\s*$/);
    if (!m) return null;
    let [a, b] = [Number(m[1]), Number(m[2])];
    if (a > b) [a, b] = [b, a];
    return a + Math.floor(rng() * (b - a + 1));
}
export function pickOne(arg, rng = Math.random) {
    const list = String(arg || '').split('|').map((x) => x.trim()).filter(Boolean).slice(0, 50);
    return list.length ? list[Math.floor(rng() * list.length)] : '';
}

/** "2 years, 3 months" / "5 days, 4 hours" / "12 minutes". */
export function spanText(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '';
    const m = Math.floor(ms / 60_000); const h = Math.floor(m / 60); const d = Math.floor(h / 24);
    const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    if (d >= 365) { const y = Math.floor(d / 365); const mo = Math.floor((d % 365) / 30); return mo ? `${plural(y, 'year')}, ${plural(mo, 'month')}` : plural(y, 'year'); }
    if (d >= 30) { const mo = Math.floor(d / 30); const dd = d % 30; return dd ? `${plural(mo, 'month')}, ${plural(dd, 'day')}` : plural(mo, 'month'); }
    if (d >= 1) { const hh = h % 24; return hh ? `${plural(d, 'day')}, ${plural(hh, 'hour')}` : plural(d, 'day'); }
    if (h >= 1) { const mm = m % 60; return mm ? `${plural(h, 'hour')}, ${plural(mm, 'minute')}` : plural(h, 'hour'); }
    return plural(Math.max(1, m), 'minute');
}
const shortSpan = (ms) => { const m = Math.max(1, Math.round(ms / 60_000)); return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`; };
const day = (t) => { const d = new Date(t); return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : ''; };

/** Category samples [{ at, game }] since the stream started → "Just Chatting 0h 20m, Elden Ring 1h 05m". */
export function gamesText(samples, startedAt, now = Date.now()) {
    const start = Date.parse(startedAt);
    const rows = (samples || []).map((r) => ({ at: Date.parse(r.at), game: String(r.game || '').trim() })).filter((r) => Number.isFinite(r.at) && r.game && (!Number.isFinite(start) || r.at >= start)).sort((a, b) => a.at - b.at);
    if (!rows.length) return '';
    const spans = [];
    for (let k = 0; k < rows.length; k++) {
        const from = k === 0 && Number.isFinite(start) ? start : rows[k].at;
        const to = k + 1 < rows.length ? rows[k + 1].at : now;
        const last = spans[spans.length - 1];
        if (last && last.game === rows[k].game) last.ms += to - from; else spans.push({ game: rows[k].game, ms: to - from });
    }
    const total = new Map();
    for (const sp of spans) total.set(sp.game, (total.get(sp.game) || 0) + sp.ms);
    return [...total].map(([g, ms]) => `${g} ${shortSpan(ms)}`).join(', ').slice(0, 300);
}

export function charityText(c) {
    if (!c) return 'no charity campaign right now';
    const money = (a) => (a && Number.isFinite(Number(a.value)) ? `${(Number(a.value) / 10 ** Number(a.decimal_places || 0)).toFixed(Number(a.decimal_places || 0))} ${a.currency || ''}`.trim() : '');
    const cur = money(c.current_amount); const goal = money(c.target_amount);
    const pct = c.target_amount?.value ? Math.floor((Number(c.current_amount?.value || 0) / Number(c.target_amount.value)) * 100) : null;
    return `${cur}${goal ? ` of ${goal}` : ''} for ${c.charity_name || 'charity'}${pct != null ? ` (${pct}%)` : ''}`;
}

// ── the resolver ───────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * deps (all optional; a missing one renders an empty value): recentChatters(channelRowId, minutes) → [{ name }]; followedAt({ profileId,
 * channelId, userId }) → ISO; twitchUser(id) → { created_at }; streamInfo({ platform, channelId }) → { live, startedAt, category };
 * categorySamples(broadcasterId, sinceIso) → [{ at, game }]; lastStreamEnd(profileId) → ISO; commandReply(channelRowId, name) → text;
 * emotes(platform, channelId) → [names]; youtubeLatest(profileId) → { title, url }; lastfmNow(profileId) → text; charity(profileId) →
 * campaign; queuePosition(profileId, userId) → { position, total }; sessionValue(profileId, name) → text; profileFor(platform, channelId) →
 * profileId.
 */
export function createVars2(deps = {}, { now = () => Date.now(), rng = Math.random, cacheMs = 30_000 } = {}) {
    const cache = new Map();
    async function cached(key, fn) {
        const hit = cache.get(key);
        if (hit && now() - hit.at < cacheMs) return hit.value;
        const value = await fn();
        if (cache.size > 2000) cache.clear();
        cache.set(key, { at: now(), value });
        return value;
    }
    const safe = async (fn, fallback = '') => { try { const v = await fn(); return v == null ? fallback : v; } catch (err) { return err?.code === 'missing_scope' || err?.code === 'no_grant' || err?.code === 'needs_reauth' ? RECONNECT_NOTE : fallback; } };

    /** One async token → text. ctx: { platform, channelId, channelRowId, userId, username, profileId, depth }. */
    async function value(name, arg, ctx) {
        const pid = ctx.profileId ?? (deps.profileFor ? await safe(() => deps.profileFor(ctx.platform, String(ctx.channelId)), null) : null);
        switch (name) {
            case 'chatter': return safe(async () => {
                const list = ((await deps.recentChatters?.(ctx.channelRowId, 15)) || []).filter((c) => String(c.name || c.username || '').toLowerCase() !== String(ctx.channelName || '').toLowerCase());
                return list.length ? String(list[Math.floor(rng() * list.length)].name || list[0].username) : String(ctx.username || '');
            });
            case 'chatters': return safe(async () => String(((await deps.recentChatters?.(ctx.channelRowId, 10)) || []).length));
            case 'followed_on': return ctx.platform !== 'twitch' ? 'Kick does not share follow dates' : safe(async () => {
                if (!pid) return '';
                const at = await cached(`fol:${ctx.channelId}:${ctx.userId}`, () => deps.followedAt?.({ profileId: pid, channelId: String(ctx.channelId), userId: String(ctx.userId) }));
                return at ? day(at) : 'not following';
            });
            case 'created_on': return ctx.platform !== 'twitch' ? 'Kick does not share account dates' : safe(async () => day((await cached(`usr:${ctx.userId}`, () => deps.twitchUser?.(String(ctx.userId))))?.created_at));
            case 'games': return safe(async () => {
                const i = await deps.streamInfo?.({ platform: ctx.platform, channelId: String(ctx.channelId) });
                if (!i?.live) return 'offline';
                if (ctx.platform === 'twitch' && deps.categorySamples) {
                    const t = gamesText(await cached(`games:${ctx.channelId}`, () => deps.categorySamples(String(ctx.channelId), i.startedAt)), i.startedAt, now());
                    if (t) return t;
                }
                return i.category ? `${i.category} ${i.startedAt ? shortSpan(now() - Date.parse(i.startedAt)) : ''}`.trim() : '';
            });
            case 'downtime': return safe(async () => {
                const i = await deps.streamInfo?.({ platform: ctx.platform, channelId: String(ctx.channelId) });
                if (i?.live) return 'live now';
                const end = pid ? await cached(`end:${pid}`, () => deps.lastStreamEnd?.(pid)) : null;
                return end ? spanText(now() - Date.parse(end)) : 'no stream on record yet';
            });
            case 'command': {
                if ((ctx.depth || 0) >= 1) return '';
                const n = String(arg || '').trim().replace(/^!+/, '').toLowerCase();
                if (!/^[a-z0-9_-]{1,50}$/.test(n)) return '';
                return safe(async () => (await deps.commandReply?.(ctx.channelRowId, n, { ...ctx, depth: (ctx.depth || 0) + 1 })) || '');
            }
            case 'emotes': return safe(async () => ((await cached(`emo:${ctx.platform}:${ctx.channelId}`, () => deps.emotes?.(ctx.platform, String(ctx.channelId)))) || []).slice(0, 40).join(' ') || 'no channel emotes');
            case 'youtube_latest': return safe(async () => { const v = pid ? await cached(`yt:${pid}`, () => deps.youtubeLatest?.(pid)) : null; return v ? `${v.title ? `${v.title} ` : ''}${v.url}`.trim() : 'no YouTube upload found'; });
            case 'lastfm': return safe(async () => (pid ? await cached(`fm:${pid}`, () => deps.lastfmNow?.(pid)) : null) || 'nothing playing on Last.fm');
            case 'charity': return ctx.platform !== 'twitch' ? '' : safe(async () => charityText(pid ? await cached(`ch:${pid}`, () => deps.charity?.(pid)) : null));
            case 'queue': return ctx.platform !== 'twitch' ? '' : safe(async () => {
                const q = pid ? await deps.queuePosition?.(pid, String(ctx.userId)) : null;
                return q?.position ? `${q.position} of ${q.total}` : 'not in the queue';
            });
            case 'session': return safe(async () => (pid ? await deps.sessionValue?.(pid, String(arg || 'summary').trim().toLowerCase().replace(/[\s_]+/g, '.')) : ''));
            default: return '';
        }
    }

    /** Fill the async tokens of a channel bot reply (before processTemplate). */
    async function fillAsync(text, ctx = {}) {
        const s = String(text || '');
        const found = [...s.matchAll(TOKEN)].filter((m) => ASYNC_NAMES.has(m[1].toLowerCase()));
        if (!found.length) return s;
        const values = new Map();
        for (const m of found.slice(0, 20)) {
            const k = m[0];
            if (!values.has(k)) values.set(k, String(await value(m[1].toLowerCase(), m[2], ctx)).replace(/\{\{|\}\}/g, '').slice(0, 400));
        }
        return s.replace(TOKEN, (all, n) => (ASYNC_NAMES.has(n.toLowerCase()) ? (values.get(all) ?? '') : all));
    }

    /** The pure tokens, after processTemplate: random, pick, then math. */
    function fillPure(text) {
        let s = String(text || '');
        s = s.replace(/\{\{random:([^{}]{1,40})\}\}/gi, (all, a) => { const v = randomIn(a, rng); return v == null ? all : String(v); });
        s = s.replace(/\{\{pick:([^{}]{1,300})\}\}/gi, (all, a) => pickOne(a, rng));
        s = s.replace(/\{\{math:([^{}]{1,100})\}\}/gi, (all, a) => { const v = evalMath(a); return v == null ? '?' : String(v); });
        return s;
    }

    return { value, fillAsync, fillPure, _cache: cache };
}

/** The stream bot automation names and how they map to the resolver (registerTemplateVars). */
export const SB_VARS = Object.freeze([
    ['stream.downtime', 'downtime', 'How long since your last stream ended'],
    ['stream.games', 'games', 'This stream\'s categories with the time in each (Twitch)'],
    ['youtube.latest', 'youtube_latest', 'Your newest YouTube upload'],
    ['lastfm.track', 'lastfm', 'What you are playing on Last.fm'],
    ['charity.progress', 'charity', 'Your Twitch charity campaign\'s progress'],
    ['user.followed_on', 'followed_on', 'The date the viewer followed (Twitch)'],
    ['user.created_on', 'created_on', 'The date the viewer\'s Twitch account was made'],
]);

/** Register the automation names on core/stream-bot/render.js. resolver: createVars2(...); channelsOf(profileId) → linked channels. */
export function registerVars2(renderMod, resolver) {
    return renderMod.registerTemplateVars?.({
        names: SB_VARS.map((v) => v[0]),
        vars: SB_VARS.filter(([, name]) => LASTFM_WORKS || name !== 'lastfm').map(([n, , d]) => ({ token: `{${n}}`, description: d })),
        values: async ({ ev, profileId, template = '' }) => {
            const out = {};
            const used = SB_VARS.filter(([n]) => String(template).toLowerCase().includes(`{${n}}`));
            for (const [n] of SB_VARS) out[n] = '';
            if (!used.length || !profileId) return out;
            const platform = ['twitch', 'kick'].includes(ev?.platform) ? ev.platform : 'twitch';
            const ctx = { profileId, platform, channelId: ev?.channelId || '', userId: ev?.user?.id || '', username: ev?.user?.name || '' };
            for (const [n, key] of used) out[n] = String(await resolver.value(key, '', ctx));
            return out;
        },
    });
}

export default { createVars2, registerVars2, evalMath, randomIn, pickOne, spanText, gamesText, charityText, VARS2, SB_VARS };
