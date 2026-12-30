/*
 * Stream bot: the numbers of this stream as values. {session.followers} and the others in every automation, timer and alert text, so also
 * in what an automation posts in Discord; {{session:followers}} in a chat command's reply. While the streamer is offline they are those of
 * the last stream. The counts come from the event log (session.js summarise()), so a restart in the middle of a stream loses nothing.
 *
 * YouTube's numbers are in none of the others (youtube/policy.js): they have values of their own, {session.youtube.followers} and so on. Where
 * YouTube is the only platform linked, it is in all of them.
 *
 * Viewers are nowhere in the log: once a minute while live the viewers of the channels together (YouTube's on their own) are read (stream-info.js) and the highest
 * and the sum are kept in the profile's settings (streamState), which outlives a restart too.
 *
 * Trigger "Stream is over" (stream.ended): once, STREAM_BREAK_MS after the last channel went offline, so neither the first of several
 * channels to end nor a lost connection sets it off. Its dedupe key is the end, so a restart does not run it again.
 *
 *   createStreamNumbers({ store, ostore, streamInfo, raise, profiles, logger, now })
 *     of(profileId) → { live, start, end, minutes, sum (summarise()), newChatters, viewers: { max, avg } | null, youtubeViewers } | null: no stream yet
 *     tick()          once a minute (start()): the viewers, and the streams that are over; streamers who are offline every fifth time
 *     forget(profileId)   something happened: the next of() reads again and the next tick() looks
 *   sessionValues(n) → { followers: '12', …, 'tips.eur': '5.00' }; summaryLine(n)   (pure)
 *   attachStreamNumbers(box)   core/stream-bot/index.js build(), after the overlays (their store reads the event log)
 * Tested in tests/stream-bot-stream-numbers.test.js.
 */
import { streamsOf, summarise, SESSION_TYPES, STREAM_MARKS, STREAM_BREAK_MS } from './session.js';
import { formatUptime } from './stream-info.js';
import { money } from './overlays/widgets.js';
import { youtubeAmong } from './youtube/policy.js';

const PLATFORMS = ['twitch', 'kick', 'youtube'];
const MINUTE = 60_000;
/** After a restart, streams that ended up to this long ago still count as just over. */
const OVER_MS = 2 * 3600_000;
const LOST_START_EVERY = 5;   // ticks between two looks at channels the log calls offline
const CACHE_MS = 10_000;

export const SESSION_VARS = Object.freeze([
    ['followers', 'New followers in this stream (while you are offline: in the last one, as for all of these)'],
    ['subs', 'Subs in this stream: new, renewed and gifted'],
    ['gifted', 'Gifted subs in this stream'],
    ['members', 'New YouTube members in this stream'],
    ['bits', 'Bits in this stream'],
    ['tips', 'Tips in this stream, each currency on its own, such as 12.50 USD + 5.00 EUR. For one of them: {session.tips.eur}'],
    ['kicks', 'Kicks given in this stream'],
    ['raids', 'Raids that came in during this stream'],
    ['raiders', 'Viewers those raids brought'],
    ['viewers.max', 'The most viewers at one time in this stream, your channels together, YouTube left out (? when it was not counted)'],
    ['viewers.avg', 'The average number of viewers in this stream'],
    ['youtube.followers', 'New YouTube subscribers in this stream. YouTube does not allow adding its numbers to others, so they are in none of the values above'],
    ['youtube.members', 'New and gifted YouTube members in this stream'],
    ['youtube.tips', 'Super Chats and Super Stickers in this stream'],
    ['youtube.viewers.max', 'The most viewers at one time on YouTube'],
    ['youtube.viewers.avg', 'The average number of viewers on YouTube'],
    ['length', 'How long this stream has been going or went on, such as 3h 20m'],
    ['newchatters', 'People who wrote in your chat for the first time ever'],
    ['summary', 'What happened in one line, without the zeros, such as 12 new followers, 3 subs and 2 raids'],
]);

const whole = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');
const many = (n, one, more = `${one}s`) => `${whole(n)} ${Math.round(n) === 1 ? one : more}`;
const list = (parts) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`);
const tipsLine = (tips) => tips.map((t) => money(t.total, t.currency)).join(' + ');

export function summaryLine(n) {
    const c = n?.sum.counts;
    const tips = n?.sum.tips.filter((t) => t.total > 0) || [];
    const y = n?.sum.youtube;
    const parts = c ? [
        [c.followers, () => many(c.followers, 'new follower')], [c.subs, () => many(c.subs, 'sub') + (c.gifted && c.gifted < c.subs ? ` (${whole(c.gifted)} gifted)` : '')], [c.members, () => many(c.members, 'new YouTube member')],
        [c.bits, () => many(c.bits, 'Bit')], [c.kicks, () => many(c.kicks, 'Kick')], [tips.length, () => `${tipsLine(tips)} in tips`],
        [y?.followers, () => many(y.followers, 'new YouTube subscriber')], [y && y.members - c.members, () => many(y.members - c.members, 'gifted YouTube member')], [y?.tips.length, () => `${tipsLine(y.tips)} in Super Chats`],
        [c.raids, () => many(c.raids, 'raid')], [n.newChatters, () => many(n.newChatters, 'first-time chatter')],
    ].filter(([v]) => v > 0).map(([, text]) => text()) : [];
    return list(parts) || 'no new followers this time';
}

/** Every value as text. n: what of() gives; null (no stream yet) reads as nothing counted. */
export function sessionValues(n) {
    const c = n?.sum.counts || {};
    const tips = n?.sum.tips.filter((t) => t.total > 0) || [];
    const y = n?.sum.youtube;
    const seen = (v, k) => (v ? whole(v[k]) : '?');
    return {
        ...Object.fromEntries(['followers', 'subs', 'gifted', 'members', 'bits', 'kicks', 'raids', 'raiders'].map((k) => [k, whole(c[k])])),
        tips: tipsLine(tips) || '0', ...Object.fromEntries(tips.filter((t) => t.currency).map((t) => [`tips.${t.currency.toLowerCase()}`, t.total.toFixed(2)])),
        'viewers.max': seen(n?.viewers, 'max'), 'viewers.avg': seen(n?.viewers, 'avg'),
        'youtube.followers': whole(y?.followers), 'youtube.members': whole(y?.members), 'youtube.tips': tipsLine(y?.tips || []) || '0', 'youtube.viewers.max': seen(n?.youtubeViewers, 'max'), 'youtube.viewers.avg': seen(n?.youtubeViewers, 'avg'),
        length: n ? formatUptime(n.start, n.end ?? n.start + n.minutes * MINUTE) : '0m', newchatters: whole(n?.newChatters), summary: summaryLine(n),
    };
}
/** One value by name; a currency nobody tipped in is 0.00. */
export const sessionValue = (values, name) => values[name] ?? (/^tips\.[a-z]{3}$/.test(name) ? '0.00' : undefined);

export function createStreamNumbers({ store, ostore, streamInfo, raise = () => {}, profiles = async () => [], logger = null, now = () => Date.now() }) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamNumbers] ${msg}`, meta); } catch { /* ignore */ } };
    const tallies = new Map();   // profileId → { start, at, max, sum, n, offAt, yt?: { max, sum, n } }
    const average = (t) => (t?.n ? { max: t.max, avg: t.sum / t.n } : null);
    const look = (t, viewers) => ({ max: Math.max(t?.max || 0, viewers), sum: (t?.sum || 0) + viewers, n: (t?.n || 0) + 1 });
    const cache = new Map();     // profileId → { at, value }
    const over = new Map();      // profileId → the end "Stream is over" ran for
    const awake = new Set();     // profiles that are live, just ended or had something happen
    let ticks = 0;
    let busy = false;
    let timer = null;

    /** The linked channels as their platforms show them now; one that cannot be asked is left out. */
    async function channelsNow(pid) {
        const out = [];
        for (const c of (await store.listChannels(pid)).filter((x) => PLATFORMS.includes(x.platform))) {
            const i = await streamInfo.get({ profileId: pid, platform: c.platform, channelId: String(c.platform_user_id) }).catch(() => null);
            if (i) out.push({ platform: c.platform, channelId: String(c.platform_user_id), live: !!i.live, viewers: Math.max(0, Number(i.viewers) || 0), startedAt: i.startedAt ? new Date(i.startedAt).getTime() : NaN });
        }
        return out;
    }

    async function tallyOf(pid, stream) {
        let t = tallies.get(pid);
        if (!t) { const p = await store.getProfile(pid).catch(() => null); t = p?.settings?.streamState || null; }
        if (!t || !(t.at >= stream.start)) t = { start: stream.start, at: stream.start, max: 0, sum: 0, n: 0, offAt: null };   // the last look was at an earlier stream
        tallies.set(pid, t);
        return t;
    }

    /** The newest stream, or null. With `channels` it also knows what the log was never told: a start, and an end. */
    async function streamOf(pid, channels = null) {
        const marks = await ostore.streamMarks(pid);
        const missed = (channels || []).filter((c) => c.live && Number.isFinite(c.startedAt)
            && !marks.some((m) => m.type === 'stream.online' && m.platform === c.platform && String(m.channelId) === c.channelId && Math.abs(new Date(m.at).getTime() - c.startedAt) < MINUTE));
        const s = streamsOf([...marks, ...missed.map((c) => ({ type: 'stream.online', platform: c.platform, channelId: c.channelId, at: c.startedAt }))], { now: now() }).at(-1) || null;
        if (!s?.live) return s;
        const { offAt } = await tallyOf(pid, s);
        return offAt && now() - offAt >= STREAM_BREAK_MS ? { ...s, live: false, end: offAt } : s;
    }

    async function sample(pid) {
        const channels = await channelsNow(pid);
        const s = await streamOf(pid, channels);
        if (!s?.live || !channels.length) return s;
        const t = await tallyOf(pid, s);
        const live = channels.filter((c) => c.live);
        if (live.length) {
            const apart = youtubeAmong(await store.listChannels(pid)) === 'beside';
            const youtube = apart && live.find((c) => c.platform === 'youtube'), others = apart ? live.filter((c) => c.platform !== 'youtube') : live;
            Object.assign(t, { at: now(), offAt: null }, others.length ? look(t, others.reduce((a, c) => a + c.viewers, 0)) : {}, youtube ? { yt: look(t.yt, youtube.viewers) } : {});
        } else if (t.offAt) return s;
        else t.offAt = now();   // the log says live and no platform does: just started, or the end was lost
        await store.setSettingsKey(pid, 'streamState', t).catch((err) => log('debug', 'viewers not kept', { error: err?.message }));
        return s;
    }

    async function of(profileId) {
        const pid = Number(profileId);
        const hit = cache.get(pid);
        if (hit && now() - hit.at < CACHE_MS) return hit.value;
        const channels = await channelsNow(pid);
        const s = await streamOf(pid, channels);
        let value = null;
        if (s) {
            const first = await tallyOf(pid, s);
            if (s.live && !first.n && !first.yt) await sample(pid);   // asked in the first minute
            const until = s.live ? now() : s.end ?? s.start;
            const [events, newChatters] = await Promise.all([ostore.eventsSince(pid, new Date(s.start), SESSION_TYPES, 5000), ostore.countSince(pid, new Date(s.start), new Date(until), 'chat.first_words')]);
            const t = await tallyOf(pid, s);
            value = { live: s.live, start: s.start, end: s.live ? null : until, minutes: Math.floor((until - s.start) / MINUTE), newChatters,
                sum: summarise(events.filter((e) => new Date(e.at).getTime() <= until), { since: s.start, alone: youtubeAmong(await store.listChannels(pid)) === 'alone' }), viewers: average(t), youtubeViewers: average(t.yt) };
        }
        if (cache.size > 2000) cache.clear();
        cache.set(pid, { at: now(), value });
        return value;
    }

    async function tick() {
        if (busy) return;
        busy = true;
        const all = ticks++ % LOST_START_EVERY === 0;
        try {
            for (const pid of all ? await profiles() : [...awake]) {
                try {
                    let s = await streamOf(pid);
                    if (s?.live || all) s = await sample(pid) ?? s;
                    const ending = s?.end != null && over.get(pid) !== s.end && now() - s.end <= OVER_MS;
                    if (s?.live || ending) awake.add(pid); else awake.delete(pid);
                    if (!ending || now() - s.end < STREAM_BREAK_MS) continue;
                    over.set(pid, s.end);
                    cache.delete(pid);
                    raise(pid, { platform: 'bot', type: 'stream.ended', channelId: null, user: null, amount: Math.floor((s.end - s.start) / MINUTE), currency: 'minutes', message: null,
                        metadata: { startedAt: new Date(s.start).toISOString(), endedAt: new Date(s.end).toISOString() }, raw: null, occurredAt: new Date(now()), dedupeKey: `stream-ended:${s.end}`, internal: true });
                } catch (err) { log('warn', 'could not look at a stream', { profileId: pid, error: err?.message }); }
            }
        } finally { busy = false; }
    }

    return {
        of, tick, forget(profileId) { cache.delete(Number(profileId)); awake.add(Number(profileId)); },
        start() { if (timer) return; timer = setInterval(() => { tick().catch((err) => log('warn', 'tick failed', { error: err?.message })); }, MINUTE); timer.unref?.(); },
        stop() { clearInterval(timer); timer = null; },
    };
}

export const STREAM_ENDED = Object.freeze({ type: 'stream.ended', label: 'Stream is over (10 minutes after your last channel ended)', group: 'Stream', platforms: ['bot'], fields: ['amount'],
    sample: Object.freeze({ amount: 200, currency: 'minutes', metadata: {} }) });

export async function attachStreamNumbers(box) {
    const { store, feed, ingest, pool, logger } = box;
    const [eventsMod, renderMod] = await Promise.all([import('./events.js'), import('./render.js')]);
    eventsMod.registerEventType(STREAM_ENDED);
    eventsMod.registerDescriber?.((ev) => (ev?.type === 'stream.ended' ? `Stream is over after ${formatUptime(new Date(0), (Number(ev.amount) || 0) * MINUTE)}` : null));
    ingest.allowInternal?.('stream.ended', { store: true });

    const numbers = createStreamNumbers({
        store, ostore: box.overlays.ostore, streamInfo: box.streamInfo, raise: (pid, ev) => ingest.internal(pid, ev), logger,
        profiles: async () => (await pool.query(`SELECT DISTINCT c.profile_id FROM \`${store.table('channels')}\` c JOIN \`${store.table('profiles')}\` p ON p.id = c.profile_id
            WHERE p.enabled = 1 AND c.platform IN (?)`, [PLATFORMS]))[0].map((r) => Number(r.profile_id)),
    });
    renderMod.registerTemplateVars({
        names: SESSION_VARS.map(([n]) => `session.${n}`), pattern: /^session\.tips\.[a-z]{3}$/,
        vars: SESSION_VARS.map(([n, description]) => ({ token: `{session.${n}}`, description })),
        async values({ profileId, template }) {
            const used = [...String(template || '').matchAll(/\{session\.([a-z.]+)\}/gi)].map((m) => m[1].toLowerCase());
            if (!used.length || !profileId) return {};
            const values = sessionValues(await numbers.of(profileId));
            return Object.fromEntries(used.map((n) => [`session.${n}`, sessionValue(values, n) ?? '']));
        },
    });

    const counted = new Set([...SESSION_TYPES, ...STREAM_MARKS, 'chat.first_words']);
    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => { if (counted.has(ev?.type)) numbers.forget(profileId); publish(profileId, ev); };
    return numbers;
}

export default { createStreamNumbers, attachStreamNumbers, sessionValues, sessionValue, summaryLine, SESSION_VARS, STREAM_ENDED };
