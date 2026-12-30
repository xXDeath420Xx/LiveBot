/*
 * Stream bot: where events come in (design §2.2). The existing receivers call these after their own work;
 * there is no second ingestion system.
 *
 *   ingest.twitch(subType, event, specKey)   core/twitch-eventsub-manager.js handleNotification()
 *   ingest.kick(eventType, event)            services/certifried-bot/kick-events.js makeHandleKickEvent()
 *   ingest.youtube(ev)                       a YouTube Live event, already normalised (core/stream-bot/youtube/service.js)
 *   ingest.tip(source, payload, ref)         Ko-fi / Throne / Fourthwall webhooks, Buy Me a Coffee poller
 *   ingest.tipForSource(row, payload)        StreamElements / Streamlabs sockets (core/stream-bot/tip-feeds.js)
 *   ingest.studio(profileId, ev)             an OBS event CertiFried Studio reported (core/stream-bot/studio.js), already normalised
 *   ingest.recordTest(profile, ev)           the Test button's sample event (stored and shown, not run)
 *   ingest.noteSent(platform, channelId, text)  chat the bot sent, so it is not taken as a trigger (echo guard)
 *   ingest.internal(profileId, ev)           an event the stream bot raises itself: studio.connected, variable.changed, and
 *                                            viewer.rank_up (ev.internal, on the viewer's Twitch or Kick; core/stream-bot/viewers)
 *   isOwnBot(platform, userId, line)         option: true for a streamer's own bot account (its chat lines are dropped like the shared
 *                                            bot's); for the channel's own account linked as the bot, only echoes of CertiFried's
 *                                            sends (line = { channelId, messageId, text }; channel-basics/self-echo.js)
 *   onChatLine(platform, channelId)          option: called for every chat line from a viewer (timers count them)
 *   optouts                                  option: core/viewer-optouts.js (viewers who chose on /privacy/viewer that their chat,
 *                                            or anything about them, is not kept). Decided once per event, before any profile:
 *                                            'chat': their chat is published (points, commands) but never stored, and the text of
 *                                            their other events is not stored; 'all': their chat reaches only the moderation
 *                                            check (setPrivateChat), their other events alert as "Anonymous", and events that
 *                                            name them are stored with the name removed (named.js redactEvent).
 *
 * A chat line CertiFried itself sent (the shared bot's login, an own bot account, or the echo of a send as the streamer) is worked
 * out ONCE, before anything is published, and marked metadata.echo = true: the live feed still shows it, but the feed's chat hooks
 * (!gif, TTS and effects commands, points, drops, games, first-wave, auto shoutouts, chat polls, the AI helper, the relay) skip it.
 *
 * Per event: channel → profile lookup (cached 60 s, misses too), the bot's own chat and echoes dropped,
 * de-duplicated on dedupeKey, stored (chat only when the profile keeps chat), pushed to the live feed and
 * to subscribed devices, then handed to the engine without waiting for the runs. Never throws.
 */
import { normaliseTwitch, normaliseKick, normaliseTip, publicEvent } from './events.js';
import { echoLine } from './channel-basics/self-echo.js';
import { namedPeople, redactEvent } from './named.js';
import crypto from 'node:crypto';

const VIEWER_PLATFORMS = new Set(['twitch', 'kick', 'youtube']);
// Opted-out viewers: a dedupe key that carries their id is stored as a keyed hash. The key is random per process, so a
// retried delivery still matches within a run, and nothing stored can be traced back to the account.
const OPTOUT_DEDUPE_KEY = crypto.randomBytes(32);
const hiddenKey = (k) => (k ? 'h:' + crypto.createHmac('sha256', OPTOUT_DEDUPE_KEY).update(String(k)).digest('hex').slice(0, 40) : k);

const CACHE_MS = 60_000;
const ECHO_MS = 30_000;
const CHAT_DEDUPE_MS = 10 * 60_000;

// Not stored in the event log (like chat when the profile keeps none): they can be very frequent.
const UNSTORED = new Set(['variable.changed']);
// Events feature modules raise themselves on a viewer's platform (ingest.allowInternal; core/stream-bot/control: first words,
// viewer arrived, viewer count, upcoming ad, chat polls).
const INTERNAL = new Set();
// Tips that belong to a Discord server (their ref): only for a streamer who still runs it.
const SERVER_TIPS = new Set(['kofi', 'fourthwall']);

export function createIngest({ store, engine, feed, hub = null, logger = null, now = () => Date.now(), ignoreLogins = [], onChatLine = null, isOwnBot = () => false, optouts = null, runsServer = async () => true } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBot] ${msg}`, meta); } catch { /* ignore */ } };
    const channelCache = new Map();   // 'platform:id' -> { at, list }
    const profileCache = new Map();   // profileId -> { at, profile }
    const echoes = new Map();         // 'platform:channelId' -> [{ text, at }]
    const chatSeen = new Map();       // dedupeKey -> at (chat is often not stored, so de-dupe in memory)
    const ignore = new Set(ignoreLogins.filter(Boolean).map((s) => String(s).toLowerCase()));
    let privateChat = null;           // (profileId, ev) => Promise: the moderation check for an 'all' viewer's chat (moderation/index.js)

    /** Drop fields of `meta` that only repeat the account (id, login or name) of `u`. */
    function withoutAccount(meta, u) {
        const own = new Set([u?.id, u?.login, u?.name].filter((v) => v != null && v !== '').map((v) => String(v).toLowerCase()));
        const out = {};
        for (const [k, v] of Object.entries(meta || {})) {
            if ((typeof v === 'string' || typeof v === 'number') && own.has(String(v).toLowerCase())) continue;
            out[k] = v;
        }
        return out;
    }

    /**
     * Opt-outs (core/viewer-optouts.js), once per event. Changes `ev` itself only for an 'all' actor's non-chat event (made
     * anonymous). Returns { privateChat: true } for an 'all' actor's chat, and { stored } when the copy to store differs from `ev`.
     */
    async function privacyFor(ev) {
        if (!optouts || !ev || ev.test || !VIEWER_PLATFORMS.has(ev.platform)) return {};
        try { await optouts.ready(); } catch { /* not started: nobody is opted out */ }
        const actor = ev.user?.id != null ? optouts.levelOf(ev.platform, ev.user.id) : null;
        if (actor === 'all' && ev.type === 'chat') {
            ev.metadata = { ...(ev.metadata || {}), privacy: 'all' };
            return { privateChat: true };
        }
        if (actor === 'all') {
            const before = ev.user;
            ev.user = optouts.anonymous(before);
            ev.message = null;
            ev.raw = null;
            ev.dedupeKey = hiddenKey(ev.dedupeKey);
            ev.metadata = { ...withoutAccount(ev.metadata, before), privacy: 'all' };
        } else if (actor === 'chat') {
            ev.metadata = { ...(ev.metadata || {}), privacy: 'chat' };
        }
        let stored = null;
        if (actor === 'chat' && ev.type !== 'chat') stored = { ...ev, message: null, raw: null };   // what they typed with it
        // Other people this event names who chose 'all': the stored copy leaves them out.
        let named = [];
        try { named = namedPeople(stored || ev); } catch { named = []; }
        const who = { ids: [], logins: [], names: [] };
        for (const p of named) {
            const plat = p.platform || ev.platform;
            if ((p.userId && optouts.levelOf(plat, p.userId) === 'all') || (!p.userId && p.login && optouts.levelOfLogin(plat, p.login) === 'all')) {
                if (p.userId) who.ids.push(String(p.userId));
                if (p.login) who.logins.push(String(p.login));
            }
        }
        if (who.ids.length || who.logins.length) {
            const base = stored || ev;
            const r = redactEvent({ platform: base.platform, type: base.type, message: base.message, metadata: base.metadata, raw: base.raw }, who);
            stored = { ...base, message: r.message, metadata: r.metadata, raw: r.raw };
            if (base.dedupeKey && who.ids.some((id) => String(base.dedupeKey).includes(id))) stored.dedupeKey = hiddenKey(base.dedupeKey);
        }
        return stored ? { stored } : {};
    }

    async function cached(map, key, load) {
        const hit = map.get(key);
        if (hit && now() - hit.at < CACHE_MS) return hit.value;
        const value = await load();
        if (map.size > 20_000) map.clear();
        map.set(key, { at: now(), value });
        return value;
    }
    const profilesForChannel = (platform, id) => cached(channelCache, `${platform}:${id}`, () => store.profilesForChannel(platform, id));
    const profileById = (id) => cached(profileCache, id, () => store.getProfile(id));

    function noteSent(platform, channelId, text) {
        const k = `${platform}:${channelId}`;
        const list = (echoes.get(k) || []).filter((e) => now() - e.at < ECHO_MS);
        list.push({ text: String(text).trim().toLowerCase(), at: now() });
        echoes.set(k, list.slice(-50));
    }
    /** Sent by CertiFried: the shared bot's login, an own bot account, or the echo of a send as the streamer. */
    function sentByUs(ev) {
        if (ev.type !== 'chat') return false;
        if (ev.metadata?.echo === true) return true;
        if (ev.user?.login && ignore.has(String(ev.user.login).toLowerCase())) return true;
        // A streamer's own bot account (Commands > Your own bot account): its chat lines are never triggers. When that account is
        // the channel's own (replies post as the streamer), only the echoes of what CertiFried sent are dropped.
        try { if (ev.user?.id != null && isOwnBot(ev.platform, String(ev.user.id), echoLine(ev))) return true; } catch { /* guard is best effort */ }
        return false;
    }
    function isEcho(ev) {
        if (ev.type !== 'chat') return false;
        if (sentByUs(ev)) return true;
        const list = (echoes.get(`${ev.platform}:${ev.channelId}`) || []).filter((e) => now() - e.at < ECHO_MS);
        const t = String(ev.message || '').trim().toLowerCase();
        return list.some((e) => e.text === t);
    }
    function chatDuplicate(key) {
        if (!key) return false;
        const t = now();
        if (chatSeen.size > 50_000) for (const [k, at] of chatSeen) if (t - at > CHAT_DEDUPE_MS) chatSeen.delete(k);
        if (chatSeen.has(key) && t - chatSeen.get(key) < CHAT_DEDUPE_MS) return true;
        chatSeen.set(key, t);
        return false;
    }

    /** Store, publish and run one event for one profile. Returns the event id (null when not stored) or 'duplicate'. */
    async function accept(target, ev, { run = true, echo = null, stored = null } = {}) {
        const profile = await profileById(target.profileId);
        if (!profile || !profile.enabled) return null;
        let eventId = null;
        // A viewer who opted out of chat (core/viewer-optouts.js): their lines are never stored, whatever the profile keeps.
        const keep = ev.test || (UNSTORED.has(ev.type) ? false : ev.type !== 'chat' || (profile.storeChat && !ev.metadata?.privacy));
        if (keep) {
            eventId = await store.insertEvent(profile.id, stored || ev);
            if (eventId === null && ev.dedupeKey) return 'duplicate';
        } else if (ev.dedupeKey && chatDuplicate(`${profile.id}:${ev.dedupeKey}`)) {   // no key: nothing to compare (was '<id>:null', so keyless events after the first were dropped)
            return 'duplicate';
        }
        const pub = publicEvent(ev, eventId);
        feed?.publish(profile.id, pub);
        try { hub?.publishEvent(profile.id, pub); } catch { /* sockets are best effort */ }
        if (run && !(echo ?? isEcho(ev))) {
            engine.handleEvent(profile, ev, eventId).catch((err) => log('error', 'engine failed', { profileId: profile.id, error: err?.message }));
        }
        return eventId;
    }

    async function fanOut(platform, ev) {
        if (!ev || ev.channelId == null) return 0;
        // Worked out once, before the feed sees it (a pending echo record is used up by the first look).
        let echo = false;
        if (ev.type === 'chat') {
            if (sentByUs(ev)) { echo = true; ev.metadata = { ...(ev.metadata || {}), echo: true }; } else echo = isEcho(ev);
        }
        if (ev.type === 'chat' && onChatLine && !echo) { try { onChatLine(platform, ev.channelId); } catch { /* counting is best effort */ } }
        const priv = echo ? {} : await privacyFor(ev);
        const targets = await profilesForChannel(platform, ev.channelId);
        let n = 0;
        for (const t of targets) {
            if (priv.privateChat) {
                // Opted out of everything: not stored, not on the live feed, no commands; the moderation check still runs.
                const profile = await profileById(t.profileId);
                if (!profile?.enabled) continue;
                if (ev.dedupeKey && chatDuplicate(`${profile.id}:${ev.dedupeKey}`)) continue;
                if (privateChat) Promise.resolve().then(() => privateChat(profile.id, publicEvent(ev, null))).catch((err) => log('debug', 'private chat check failed', { profileId: profile.id, error: err?.message }));
                n++;
                continue;
            }
            if ((await accept(t, ev, { echo, stored: priv.stored || null })) !== 'duplicate') n++;
        }
        return n;
    }

    const safe = (name, fn) => async (...args) => {
        try { return await fn(...args); } catch (err) {
            log('warn', `${name} ingest failed`, { error: err?.message });
            return 0;
        }
    };

    return {
        twitch: safe('twitch', async (subType, event, specKey) => fanOut('twitch', normaliseTwitch(subType, event, specKey))),
        kick: safe('kick', async (eventType, event) => fanOut('kick', normaliseKick(eventType, event))),
        youtube: safe('youtube', async (ev) => (ev?.platform === 'youtube' ? fanOut('youtube', ev) : 0)),
        tip: safe('tip', async (source, payload, ref) => {
            const ev = normaliseTip(source, payload);
            if (!ev) return 0;
            const targets = await store.profilesForTip(source, String(ref ?? '').toLowerCase());
            let n = 0;
            for (const t of targets) {
                if (SERVER_TIPS.has(source) && !await runsServer((await profileById(t.profileId))?.ownerDiscordId, String(ref))) {
                    store.setTipSourceStatus(t.sourceId, 'error', 'You no longer manage that server, so its tips are not passed on.').catch(() => {});
                    continue;
                }
                await accept(t, ev);
                store.touchTipSource(t.sourceId).catch(() => {});
                n++;
            }
            return n;
        }),
        tipForSource: safe('tip feed', async (row, payload) => {
            const ev = normaliseTip(row.source, payload);
            if (!ev) return 0;
            await accept({ profileId: row.profileId }, ev);
            store.touchTipSource(row.id).catch(() => {});
            return 1;
        }),
        studio: safe('studio', async (profileId, ev) => {
            if (!ev || ev.platform !== 'studio') return 0;
            await accept({ profileId: Number(profileId) }, ev);
            return 1;
        }),
        internal: safe('internal', async (profileId, ev) => {
            if (!ev || !(['studio', 'bot'].includes(ev.platform) || (ev.internal === true && (ev.type === 'viewer.rank_up' || INTERNAL.has(ev.type))))) return 0;
            await accept({ profileId: Number(profileId) }, ev);
            return 1;
        }),
        async recordTest(profile, ev) {
            const id = await store.insertEvent(profile.id, { ...ev, test: true });
            const pub = publicEvent({ ...ev, test: true }, id);
            feed?.publish(profile.id, pub);
            try { hub?.publishEvent(profile.id, pub); } catch { /* ignore */ }
            return id;
        },
        noteSent,
        isEcho,
        /** The moderation check that still runs on the chat of a viewer who opted out of everything. */
        setPrivateChat(fn) { privateChat = typeof fn === 'function' ? fn : null; },
        /** Let internal(profileId, ev) take this event type when ev.internal is true; store: false keeps it out of the event log. */
        allowInternal(type, { store = true } = {}) { INTERNAL.add(String(type)); if (!store) UNSTORED.add(String(type)); },
        invalidate(profileId = null) {
            channelCache.clear();
            if (profileId == null) profileCache.clear(); else profileCache.delete(Number(profileId));
        },
    };
}

export default { createIngest };
