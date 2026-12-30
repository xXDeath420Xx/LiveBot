/*
 * Stream bot overlays: the live side (design §9). Overlay pages in OBS connect over SSE
 * (/stream/bot/overlay/<type>/<key>/events) and this service sends them what to show.
 *
 *   createOverlayService({ store, ostore, sounds, media, render, nowPlaying, synthesize, images, logger, now, baseUrl })
 *     attach(overlay, client, { preview }) → detach()   client = { send(event, data), close() } (openSse())
 *     onEvent(profileId, ev)            every event the live feed publishes: alerts, the event list, goals, counters,
 *                                       now playing (core/stream-bot/overlays/index.js taps feed.publish)
 *     onChat(platform, result)          a chat message, deletion, viewer clear or chat clear (chat.js), for Chat overlays
 *     dispatch(d)                       io.dispatch for target 'overlay' (overlay.alert, overlay.text, overlay.media):
 *                                       a dispatch row like Studio's, sent to the chosen overlay's open pages, or queued
 *                                       until one opens (queueSeconds), then acked by the page (report)
 *     report(overlay, body)             the page acknowledges a dispatch
 *     isConnected(profileId, capability?)  an overlay page open in OBS (previews on the dashboard do not count)
 *     testAlert(profileId, overlayId, key, amount) → { sent }   the Overlays tab's Test buttons
 *     replayAlert(profileId, ev) → { sent, reason? }   Studio Web's Replay: a stored event's alert again (nothing counted)
 *     previewAlert(overlay, config, key, amount) → { alert, general } | null   the editor's preview of unsaved settings
 *     changeGoal(profileId, overlayId, mode, n) → { ok, current, target }   the "Change a goal" action and the dashboard
 *     goalsOf(profileId) / goalRead(…)  goals that show a real number (config.js GOAL_READS), for goal-numbers.js
 *     invalidate(overlayId, { closeAll })  settings saved (pages restyle at once) or key regenerated (pages closed)
 *     onStudioRequest(conn, method, params)   'overlays.list' → { overlays: [{ id, type, name, sourceName, url, width, height, audio }] }
 *                                       params.others (Studio Web): also what addObsSource(async (profileId) → entry | null) added, such as Media Share
 *     ttsAudio(overlay, id) → Buffer | null   a tip or cheer message read aloud (Piper on this server, see below)
 *     status(profileId) → { [overlayId]: { online, previews } }
 *     testWidget(profileId, overlayId) → { sent }   a widget's Test button (invented frames, nothing stored or counted)
 *     chatPoll(profileId, { action: 'start'|'end', title, options, durationSec }) → { ok, id | error }   starts or ends a chat poll
 *                                       through core/stream-bot/control/chat-polls.js (its poll.* events reach the Poll widget)
 *     labelValues(overlay) / labelText(overlay, key)   stream labels, also as plain text for OBS text sources
 *     onQueueChanged(profileId)         2026-12-02: a song request was added, approved, removed or cleared (music service
 *                                       onQueueChanged): Now playing overlays with "Show up next" read upNext() again and get an
 *                                       'upnext' frame { items } when the list differs. A new song (music.song_changed) does the
 *                                       same, and the 5 s timer compares autoplayKey() (player state only) to notice autoplay
 *                                       moving on; nothing asks Spotify. upNext(profileId, n, { showRequester }) and
 *                                       autoplayKey(profileId, n) come from core/stream-bot/music/service.js.
 *     onHeart(profileId, view)          Studio 0.2.14: a heart-rate reading (core/stream-bot/heart, at most once a second) to
 *                                       the profile's Heart rate overlays; heartView(profileId) gives a page its first state
 *     use(plugin)                       wave 4b (core/stream-bot/wave4b): a plugin owns more overlay types and hooks into pages.
 *                                       Every hook is optional: types[], bind(svc) (svc = { forProfile, all, sendAll, invalidate,
 *                                       entry }), pageConfig(o, cfg), initialState(o), onAttach(entry, client, { preview }),
 *                                       onEvent(profileId, ev), wantsChat(), onChat(profileId, r), test(o) (frames sent as 'ext'),
 *                                       stale(profileId), tick() (every 5 s), stop(), onGoal(pid, goal, before) (Wave D). A hook that throws never breaks the service.
 *
 * Widgets (widgets.js holds their rules): train (Twitch hype train bar and a sub train across Twitch, Kick and YouTube),
 * tipjar (a running total kept in the overlay's state like a goal, reset when the stream goes live), credits (this stream's
 * supporters from the event log, plus moderators seen in chat), emotewall (emotes from chat, 7TV / BTTV / FFZ through
 * emotes.js), poll (Twitch polls, predictions and CertiFried chat polls, all from their poll.* / prediction.* events), labels (latest follower, sub, tip, top cheer from the event log) and viewers (stream-info.js, every 30 seconds).
 * A widget whose Twitch part needs a scope the streamer has not granted shows "Reconnect Twitch to enable" there instead.
 *
 * Alerts are queued on the page, one at a time, never overlapping; sounds and read-aloud messages play inside the
 * browser source, so OBS's own audio tracks decide whether they reach the VOD.
 *
 * Read aloud: browser speechSynthesis inside OBS is not used. OBS's browser (CEF) on Windows often lists no voices,
 * and where it speaks, the voice goes straight to the Windows output instead of through the browser source, so it
 * would reach the VOD whatever the streamer set in OBS. The message is synthesised here with CertiFried's Piper voices
 * (utils/piper-tts.js, offline on this server) and played by the page like an alert sound.
 */
import crypto from 'node:crypto';
import { getFronters as proxyFronters, onFrontChange as onProxyFrontChange } from '../../proxy/store.js';
import { avatarUrl as proxyAvatarUrl } from '../../proxy/avatars.js';
import { overlayType, typesFor, alertKeyFor, alertAmount, pickVariation, sampleFor, goalIncrement, goalNow, jarNow, GOAL_READS, withDefaults, ALERT_KINDS, LIMITS, FONTS, LABEL_KEYS, LABEL_TITLE } from './config.js';
import { summarise, SESSION_TYPES } from '../session.js';
import { youtubeAmong } from '../youtube/policy.js';
import { visibleFor, withoutGifs } from './chat.js';
import { splitEmotes } from './emotes.js';
import {
    jarAmount, trainIncrement, hypeView, twitchPollView, predictionView, chatPollView, creditsFrom, labelLine, sessionLine, goalLine, labelText as labelTextOf,
    blockedText, sampleFrames, sampleState, money,
} from './widgets.js';
import { describeEvent, publicEvent } from '../events.js';
import { TEXT_SIZES, MEDIA_SIZES } from './actions.js';
import { createExtraWidgets } from './extra-widgets.js';

export const SERVICE_LIMITS = Object.freeze({
    clientsPerOverlay: 6, chatRing: 60, ttsPending: 6, ttsCache: 40, ttsTtlMs: 10 * 60_000, ttsWaitMs: 20_000, channelCacheMs: 60_000,
    goalWriteMs: 2_000, counterRefreshMs: 30_000, nowPlayingMs: 5_000, goalCacheMs: 60_000,
    viewersMs: 30_000, labelsCacheMs: 15_000, featuresMs: 5 * 60_000, pollOptions: 6, pollTitle: 120, pollOption: 60, pollSec: [10, 3600], modsSeen: 300,
    creditsLookbackMs: 36 * 3600_000, creditsFallbackMs: 12 * 3600_000, sampleMs: 10_000,
});
const GOAL_TYPES = new Set(['follow', 'sub', 'resub', 'gift_sub', 'membership', 'cheer', 'bits.used', 'kicks.gifted', 'tip']);
const JAR_TYPES = new Set(['tip', 'cheer', 'bits.used', 'kicks.gifted']);
const LABEL_TYPES = new Set(['follow', 'sub', 'resub', 'gift_sub', 'membership', 'tip', 'cheer', 'bits.used', 'kicks.gifted', 'raid', 'stream.online']);
const THIRD_PARTY = /^img\/(7tv|bttv|ffz)-emote\//;

export function createOverlayService({
    store, ostore, sounds = null, media = null, render = null, nowPlaying = () => null, synthesize = null, images = null,
    logger = null, now = () => Date.now(), baseUrl = 'https://certifriedmultitool.com', limits = {}, timers = true,
    twitchFeatures = null, viewerCounts = null, emotes = null, chatPolls = () => null, heartView = null, random = Math.random,
    upNext = null, autoplayKey = null,
} = {}) {
    const L = { ...SERVICE_LIMITS, ...limits };
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotOverlay] ${msg}`, meta); } catch { /* ignore */ } };
    const entries = new Map();        // overlayId -> { overlay, clients: Set<client> }
    const chatRing = new Map();       // profileId -> [message]
    const channelCache = new Map();   // 'platform:id' -> { at, profiles: [profileId] }
    const goals = new Map();          // profileId -> { at, list: [{ id, config, state }] }
    const goalWrites = new Map();     // overlayId -> timer
    const tts = new Map();            // ttsId -> { overlayId, at, promise, buffer }
    const lastNow = new Map();        // overlayId -> now playing signature
    const lastUpNext = new Map();     // overlayId -> the up next list last sent (JSON)
    const lastAuto = new Map();       // overlayId -> autoplayKey() when the list was last read
    const upSeq = new Map();          // overlayId -> newest up next read (an older, slower read is not sent over it)
    const jars = new Map();           // profileId -> { at, list: [{ id, config, alone, total, youtube }] }
    const trains = new Map();         // overlayId -> { count, lastAt, last }
    const hype = new Map();           // profileId -> hypeView
    const polls = new Map();          // profileId -> { twitch, prediction, chat } views
    const chatEnds = new Map();       // chat poll id -> when it ends (polls started from the dashboard)
    const labelCache = new Map();     // profileId -> { at, values: { [key]: { name, detail } | null }, scope }
    const mods = new Map();           // profileId -> Map(login -> name), moderators seen in chat since the stream went live
    const features = new Map();       // profileId -> { at, set: Set | null }
    const twitchIds = new Map();      // profileId -> { at, id }
    const lastViewers = new Map();    // overlayId -> signature
    const base = String(baseUrl || '').replace(/\/+$/, '');

    const forProfile = (profileId) => [...entries.values()].filter((e) => e.overlay.profileId === Number(profileId) && e.clients.size);
    const live = (e) => [...e.clients].filter((c) => !c.preview).length;
    const sendAll = (e, event, data) => { let n = 0; for (const c of e.clients) { try { if (c.send(event, data) !== false) n++; } catch { /* closed */ } } return n; };
    // Wave 3 (extra-widgets.js): Stream Boss state, Sponsors' images, Clock.
    const extra = createExtraWidgets({ ostore, media, persist: (...a) => persistState(...a), entries, sendAll, now, log });
    // Wave 4b plugins (use() below): the Leaderboard and Custom widget overlay types, countdowns sent again to a page that reloads.
    const plugins = [];
    const pluginFor = (type) => plugins.find((p) => Array.isArray(p.types) && p.types.includes(type)) || null;
    function callAll(name, ...args) {
        for (const p of plugins) {
            if (typeof p[name] !== 'function') continue;
            try { const r = p[name](...args); if (r && typeof r.catch === 'function') r.catch((err) => log('warn', `plugin ${name} failed`, { error: err?.message })); } catch (err) { log('warn', `plugin ${name} failed`, { error: err?.message }); }
        }
    }

    // ── what a page needs to draw ──
    function pageConfig(o) {
        const t = overlayType(o.type);
        const fontCss = (k) => FONTS[k]?.css || FONTS.system.css;
        const cfg = JSON.parse(JSON.stringify(o.config || {}));
        if (cfg.general) cfg.general.fontCss = fontCss(cfg.general.font);
        else if (cfg.font) cfg.fontCss = fontCss(cfg.font);
        if (o.type === 'alerts') {
            delete cfg.alerts;   // the page gets each alert's settings with the alert itself
            // Custom code never goes to the page: it loads the sandboxed frame by URL (the route decides whether it may).
            if (cfg.general?.code) cfg.general.code = { enabled: !!cfg.general.code.enabled };
        }
        try { pluginFor(o.type)?.pageConfig?.(o, cfg); } catch (err) { log('warn', 'plugin pageConfig failed', { error: err?.message }); }
        return { type: o.type, label: t?.label || o.type, config: cfg, textSizes: TEXT_SIZES, mediaSizes: MEDIA_SIZES, canvasFont: fontCss(o.config?.font || o.config?.general?.font),
            ...(o.type === 'labels' ? { labelTitles: LABEL_TITLE } : {}) };
    }

    const eventItem = (ev) => ({ id: ev.id ?? null, type: ev.type, platform: ev.platform, name: ev.user?.name || null, text: describeEvent(ev).slice(0, 200), at: ev.occurredAt || new Date(now()).toISOString() });

    async function initialState(o) {
        try {
            switch (o.type) {
                case 'events': {
                    const rows = await store.listEvents(o.profileId, { limit: 60, includeTest: false });
                    // A backfilled row with no viewer (core/stream-bot/backfill.js: counted, name never stored) is not a recent event to show.
                    return { items: rows.filter((r) => o.config.types.includes(r.type) && !(r.metadata?.backfilled && !r.user?.name)).slice(0, o.config.max).map((r) => eventItem(publicEvent(r, r.id))) };
                }
                case 'goal': {
                    const g = (await goalsFor(o.profileId)).find((x) => x.id === o.id);
                    return goalView(o, g || goalNow(o));
                }
                case 'counter': return { value: await counterValue(o) };
                case 'nowplaying': return { now: nowCard(o), upNext: (await readUpNext(o)) || [] };
                case 'chat': return { messages: (chatRing.get(o.profileId) || []).filter((m) => visibleFor(m, o.config)).slice(-o.config.maxMessages).map((m) => (o.config.gifs ? m : withoutGifs(m))) };
                case 'scene': return { media: await sceneMedia(o) };
                case 'train': return { hype: hype.get(o.profileId) || null, sub: trainView(o), blocked: await blockedFor(o) };
                case 'tipjar': { const j = (await jarsFor(o.profileId)).find((x) => x.id === o.id); return jarView(o, j || o.state || {}); }
                case 'credits': return { sections: await creditsFor(o), title: o.config.title };
                case 'poll': return { ...pollState(o.profileId), blocked: await blockedFor(o) };
                case 'labels': return { values: await labelValues(o) };
                case 'viewers': return { counts: await countsFor(o.profileId) };
                case 'heartrate': return { heart: heartOf(o.profileId) };
                case 'front': return { front: await frontFor(o.profileId) };
                case 'boss': case 'sponsors': case 'clock': return await extra.initialState(o);
                default: { const p = pluginFor(o.type); return p?.initialState ? await p.initialState(o) : {}; }
            }
        } catch (err) {
            log('warn', 'initial state failed', { overlayId: o.id, error: err?.message });
            return {};
        }
    }

    // ── widgets ──
    const cachedEntry = (map, key, ms) => { const h = map.get(key); return h && now() - h.at < ms ? h : null; };
    async function featuresFor(profileId) {
        if (!twitchFeatures) return null;
        const hit = cachedEntry(features, profileId, L.featuresMs);
        if (hit) return hit.set;
        let set = null;
        try { set = await twitchFeatures(profileId); } catch (err) { log('debug', 'twitch features failed', { error: err?.message }); set = null; }
        features.set(profileId, { at: now(), set });
        return set;
    }
    async function blockedFor(o) { return blockedText(o.type, o.config, await featuresFor(o.profileId)); }
    async function twitchIdOf(profileId) {
        const hit = cachedEntry(twitchIds, profileId, L.featuresMs);
        if (hit) return hit.id;
        let id = null;
        try { id = (await store.listChannels(profileId)).find((c) => c.platform === 'twitch')?.platform_user_id ?? null; } catch { id = null; }
        twitchIds.set(profileId, { at: now(), id: id == null ? null : String(id) });
        return id == null ? null : String(id);
    }

    // sub train (per overlay, its own time window) and hype train (per profile, from Twitch)
    function trainView(o) {
        const t = trains.get(o.id);
        if (!t || !o.config.showSubTrain) return null;
        const endsAt = t.lastAt + o.config.subTrainSec * 1000;
        if (endsAt <= now() || Math.max(t.count, t.youtube) < o.config.subTrainMin) return null;
        return { count: t.count, ...(t.youtube ? { youtube: t.youtube } : {}), endsAt: new Date(endsAt).toISOString(), last: t.last };
    }
    /** One train, two counts: YouTube's members ride along with a number of their own (youtube/policy.js). */
    async function bumpTrain(o, ev, inc) {
        const part = ev.platform === 'youtube' && !(await youtubeAlone(o.profileId)) ? 'youtube' : 'count';
        const t = trains.get(o.id);
        const fresh = !t || now() - t.lastAt > o.config.subTrainSec * 1000;
        const next = { count: fresh ? 0 : t.count, youtube: fresh ? 0 : t.youtube, lastAt: now(), last: ev.user?.name ? String(ev.user.name).slice(0, 40) : (t?.last || null) };
        next[part] += inc;
        trains.set(o.id, next);
        return trainView(o);
    }

    /** Is YouTube the only platform linked? Next to others its part of a goal or a jar stands beside the number (youtube/policy.js). */
    async function youtubeAlone(profileId) {
        try { return youtubeAmong(await store.listChannels(profileId)) === 'alone'; } catch { return false; }
    }

    // tip jar: a running total per overlay, kept like a goal's progress; youtube: its Super Chats
    async function jarsFor(profileId) {
        const hit = jars.get(profileId);
        if (hit && now() - hit.at < L.goalCacheMs) return hit.list;
        const alone = await youtubeAlone(profileId);
        const pending = new Map((hit?.list || []).filter((j) => goalWrites.has(j.id)).map((j) => [j.id, j]));
        const list = (await ostore.list(profileId)).filter((o) => o.type === 'tipjar').map((o) => {
            const s = pending.get(o.id) || o.state || {};
            return { id: o.id, config: o.config, alone, total: Number(s.total) || 0, youtube: Number(s.youtube) || 0 };
        });
        jars.set(profileId, { at: now(), list });
        return list;
    }
    const jarView = (o, j) => {
        const { total, youtube } = jarNow({ config: o.config, alone: j.alone, state: j });
        return { total, target: o.config.target, title: o.config.title, label: money(total, null, o.config.symbol), targetLabel: money(o.config.target, null, o.config.symbol),
            ...(youtube ? { youtube: money(youtube, null, o.config.symbol) } : {}) };
    };
    function persistState(profileId, id, state) {
        if (goalWrites.has(id)) clearTimeout(goalWrites.get(id));
        const t = setTimeout(() => {
            goalWrites.delete(id);
            ostore.setState(profileId, id, { ...state, updatedAt: new Date(now()).toISOString() }).catch((err) => log('warn', 'state write failed', { error: err?.message }));
        }, L.goalWriteMs);
        t.unref?.();
        goalWrites.set(id, t);
    }
    async function addToJar(profileId, j, amount, ev) {
        const part = ev?.platform === 'youtube' ? 'youtube' : 'total';
        j[part] = Math.max(0, Math.round((j[part] + amount) * 100) / 100);
        const { total, youtube } = j;
        persistState(profileId, j.id, { total, youtube });
        const e = entries.get(j.id);
        if (!e) return;
        e.overlay = { ...e.overlay, state: { ...(e.overlay.state || {}), total, youtube } };
        const add = amount > 0 ? { amount, label: money(amount, null, e.overlay.config.symbol), name: ev?.user?.name ? String(ev.user.name).slice(0, 40) : null } : null;
        sendAll(e, 'tipjar', { ...jarView(e.overlay, j), add });
    }
    const emptyJar = (profileId, j) => { j.total = j.youtube = 0; return addToJar(profileId, j, 0, null); };
    async function resetJar(profileId, overlayId) {
        const j = (await jarsFor(Number(profileId))).find((x) => x.id === Number(overlayId));
        if (!j) return { ok: false, error: 'that tip jar no longer exists' };
        await emptyJar(Number(profileId), j);
        return { ok: true, total: 0 };
    }

    // credits: this stream's supporters from the event log, and moderators seen in chat
    async function creditsFor(o) {
        const pid = o.profileId;
        const start = await ostore.lastStreamStart(pid, new Date(now() - L.creditsLookbackMs)).catch(() => null);
        const since = start || new Date(now() - L.creditsFallbackMs);
        const rows = await ostore.eventsSince(pid, since, ['follow', 'sub', 'resub', 'gift_sub', 'membership', 'raid', 'cheer', 'bits.used', 'tip', 'kicks.gifted', 'charity']).catch(() => []);
        const modNames = [...(mods.get(pid)?.values() || [])];
        try { for (const n of await ostore.moderatorsSince?.(pid, since) || []) if (!modNames.some((m) => m.toLowerCase() === n.toLowerCase())) modNames.push(n); } catch { /* chat may not be kept */ }
        const bots = await ostore.botsOf?.(pid);
        return creditsFrom(rows, modNames.filter((n) => !bots?.has(n)), o.config.sections);
    }

    // polls and predictions (Twitch's own, and CertiFried chat polls from core/stream-bot/control/chat-polls.js)
    function pollState(profileId) {
        const p = polls.get(profileId) || {};
        return { twitch: p.twitch || null, prediction: p.prediction || null, chat: p.chat || null };
    }
    function notePoll(pid, ev) {
        const p = polls.get(pid) || {};
        if (ev.type.startsWith('prediction.')) p.prediction = predictionView(ev);
        else if (ev.metadata?.chat) {
            p.chat = chatPollView(ev, chatEnds.get(ev.metadata.id) || null);
            if (ev.type === 'poll.end') chatEnds.delete(ev.metadata.id);
        } else p.twitch = twitchPollView(ev);
        polls.set(pid, p);
    }
    const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
    async function chatPoll(profileId, { action, title, options, durationSec } = {}) {
        const pid = Number(profileId);
        const cp = chatPolls();
        if (!cp) return { ok: false, error: 'Chat polls start after the next CertiFried restart.' };
        if (action === 'end') {
            const r = await cp.end(pid, 'completed');
            return r.ok ? { ok: true } : { ok: false, error: 'No chat poll is running.' };
        }
        const t = clean(title, L.pollTitle);
        const opts = (Array.isArray(options) ? options : String(options ?? '').split(/\r?\n/)).map((x) => clean(x, L.pollOption)).filter(Boolean);
        if (!t) return { ok: false, error: 'Give the poll a question.' };
        if (opts.length < 2 || opts.length > L.pollOptions) return { ok: false, error: `A chat poll needs 2 to ${L.pollOptions} answers, one per line.` };
        const secs = Math.min(L.pollSec[1], Math.max(L.pollSec[0], Math.round(Number(durationSec) || 60)));
        const r = await cp.start(pid, { title: t, choices: opts, seconds: secs, platforms: ['twitch', 'kick', 'youtube'] });
        if (!r.ok) return { ok: false, error: String(r.error || 'The chat poll did not start.').replace(/^./, (c) => c.toUpperCase()) + (/\.$/.test(r.error || '') ? '' : '.') };
        chatEnds.set(r.id, now() + secs * 1000);
        if (chatEnds.size > 200) chatEnds.delete(chatEnds.keys().next().value);
        const p = polls.get(pid);
        if (p?.chat?.id === r.id && p.chat.status === 'active') p.chat.endsAt = new Date(now() + secs * 1000).toISOString();
        pushPolls(pid);
        return { ok: true, id: r.id };
    }
    function pushPolls(profileId) {
        for (const e of forProfile(profileId)) if (e.overlay.type === 'poll') sendAll(e, 'poll', pollState(profileId));
    }

    // stream labels (Studio Web, 2026-11-22: latest cheer, raid and gifter, top donor and gifter, this stream's numbers, a goal)
    async function labelValues(o) {
        const pid = o.profileId;
        const scope = o.config?.topCheerScope || 'stream';
        const hit = labelCache.get(pid);
        let values = hit && hit.scope === scope && now() - hit.at < L.labelsCacheMs ? hit.values : null;
        if (!values) {
            const streamStart = (await ostore.lastStreamStart(pid, new Date(now() - L.creditsLookbackMs)).catch(() => null)) || new Date(now() - L.creditsFallbackMs);
            const start = scope === 'stream' ? streamStart : null;
            const none = () => null;
            const [f, s, t, c, lc, lk, lr, lg, events, allTip, allGift] = await Promise.all([
                ostore.latestEvent(pid, ['follow']).catch(none),
                ostore.latestEvent(pid, ['sub', 'resub', 'gift_sub', 'membership'], { where: (e) => !(e.type === 'sub' && e.metadata?.isGift) && !(e.type === 'membership' && (e.platform !== 'youtube' || e.metadata?.kind === 'gift')) }).catch(none),
                ostore.latestEvent(pid, ['tip'], { where: (e) => e.metadata?.kind !== 'jewels' }).catch(none),
                ostore.biggestEvent(pid, 'cheer', start).catch(none),
                ostore.latestEvent(pid, ['cheer', 'bits.used'], { where: (e) => e.type === 'cheer' || (e.metadata?.kind !== 'cheer' && Number(e.amount) > 0) }).catch(none),
                ostore.latestEvent(pid, ['kicks.gifted']).catch(none),
                ostore.latestEvent(pid, ['raid']).catch(none),
                ostore.latestEvent(pid, ['gift_sub']).catch(none),
                ostore.eventsSince ? ostore.eventsSince(pid, streamStart, SESSION_TYPES, 5000).catch(() => []) : [],
                scope === 'all' && ostore.topActor ? ostore.topActor(pid, ['tip']).catch(none) : null,
                scope === 'all' && ostore.topActor ? ostore.topActor(pid, ['gift_sub']).catch(none) : null,
            ]);
            const sum = summarise(events || [], { since: streamStart, alone: await youtubeAlone(pid) });
            const tip = scope === 'all' ? allTip : sum.top.tipper && { name: sum.top.tipper.name, amount: sum.top.tipper.amount, currency: sum.top.tipper.currency };
            const gift = scope === 'all' ? allGift : sum.top.gifter && { name: sum.top.gifter.name, amount: sum.top.gifter.count };
            values = {
                latest_follower: labelLine('latest_follower', f), latest_sub: labelLine('latest_sub', s), latest_tip: labelLine('latest_tip', t), top_cheer: labelLine('top_cheer', c),
                latest_cheer: labelLine('latest_cheer', lc), latest_kicks: labelLine('latest_kicks', lk), latest_raid: labelLine('latest_raid', lr), latest_gifter: labelLine('latest_gifter', lg),
                top_donor: labelLine('top_donor', tip), top_gifter: labelLine('top_gifter', gift),
                session_followers: sessionLine('session_followers', sum), session_subs: sessionLine('session_subs', sum),
                session_bits: sessionLine('session_bits', sum), session_kicks: sessionLine('session_kicks', sum), session_tips: sessionLine('session_tips', sum),
            };
            labelCache.set(pid, { at: now(), values, scope });
        }
        const items = o.config?.items || LABEL_KEYS;
        if (items.includes('goal_progress')) {
            const goalsList = await goalsFor(pid).catch(() => []);
            const want = o.config?.goalId;
            const g = want === '' || want == null ? goalsList[0] : goalsList.find((x) => x.id === Number(want));
            values = { ...values, goal_progress: goalLine(g) };
        }
        return pick(values, o);
    }
    function pick(values, o) {
        const items = o.config?.items || LABEL_KEYS;
        return Object.fromEntries(LABEL_KEYS.filter((k) => items.includes(k)).map((k) => [k, values[k] || null]));
    }
    async function labelText(o, key) {
        if (!LABEL_KEYS.includes(key)) return null;
        const v = await labelValues({ ...o, config: { ...o.config, items: LABEL_KEYS } });
        return labelTextOf(v[key], o.config?.empty || '');
    }
    /** Every label's value now, for Studio Web's Labels page: { values, titles }. A labels overlay's settings apply when given. */
    async function labelsSnapshot(profileId, o = null) {
        const cfg = { topCheerScope: 'stream', goalId: '', ...(o?.config || {}), items: LABEL_KEYS };
        return { values: await labelValues({ profileId: Number(profileId), config: cfg }), titles: LABEL_TITLE };
    }
    /** A goal moved: open label overlays showing goal progress get the new numbers. */
    async function pushGoalLabels(profileId) {
        for (const e of forProfile(Number(profileId))) {
            if (e.overlay.type !== 'labels' || !(e.overlay.config?.items || []).includes('goal_progress')) continue;
            try { sendAll(e, 'labels', { values: await labelValues(e.overlay) }); } catch (err) { log('warn', 'goal label update failed', { error: err?.message }); }
        }
    }

    // viewer count
    async function countsFor(profileId) {
        if (!viewerCounts) return { live: false, platforms: {} };
        try { return await viewerCounts(profileId); } catch { return { live: false, platforms: {} }; }
    }

    // heart rate (Studio 0.2.14): kept in memory by core/stream-bot/heart, never stored
    const NO_HEART = Object.freeze({ bpm: null, at: null, live: false, source: null, min: null, max: null, avg: null, count: 0, battery: null, history: [] });
    function heartOf(profileId) {
        if (!heartView) return NO_HEART;
        try { return heartView(profileId) || NO_HEART; } catch { return NO_HEART; }
    }
    // Who is fronting (core/proxy): the profile owner's proxy system. Pushed when the front changes in any process (cache bus).
    async function frontFor(profileId) {
        try {
            const owner = (await store.getProfile?.(profileId))?.owner_discord_id;
            if (!owner) return { members: [], hasSystem: false };
            const list = await proxyFronters(owner);
            return { hasSystem: true, members: list.map((m) => ({ name: String(m.display_name || m.name || '').slice(0, 80), pronouns: m.pronouns || '',
                color: m.color || null, avatar: proxyAvatarUrl(m.avatar_file, '') })) };   // same-origin path: the overlay page's CSP
        } catch (err) { log('warn', 'front read failed', { error: err?.message }); return { members: [], hasSystem: false }; }
    }
    onProxyFrontChange(async (userId) => {
        try {
            const p = await store.getProfileByOwner?.(userId);
            if (!p?.id) return;
            const open = forProfile(p.id).filter((e) => e.overlay.type === 'front');
            if (!open.length) return;
            const view = await frontFor(p.id);
            for (const e of open) sendAll(e, 'front', { front: view });
        } catch (err) { log('warn', 'front push failed', { error: err?.message }); }
    });
    function onHeart(profileId, view) {
        let n = 0;
        for (const e of forProfile(profileId)) if (e.overlay.type === 'heartrate') n += sendAll(e, 'heart', { heart: view });
        return n;
    }

    // the Test button of a widget: invented frames to its open pages, nothing stored or counted
    async function testWidget(profileId, overlayId) {
        const e = entries.get(Number(overlayId));
        if (!e || e.overlay.profileId !== Number(profileId)) return { sent: 0 };
        let n = 0;
        if (e.overlay.type === 'boss') return { sent: sendAll(e, 'boss', extra.test(e.overlay)) };
        const plug = pluginFor(e.overlay.type);
        if (plug?.test) return { sent: sendAll(e, 'ext', plug.test(e.overlay)) };
        for (const [name, data] of sampleFrames(e.overlay.type, e.overlay.config, now())) n = Math.max(n, sendAll(e, name, data));
        const sample = sampleState(e.overlay.type, e.overlay.config);
        if (sample) {
            n = sendAll(e, 'config', { ...pageConfig(e.overlay), state: sample });
            clearTimeout(e.sampleTimer);
            e.sampleTimer = setTimeout(() => {
                initialState(e.overlay).then((state) => sendAll(e, 'config', { ...pageConfig(e.overlay), state })).catch(() => {});
            }, L.sampleMs);
            e.sampleTimer.unref?.();
        }
        return { sent: n };
    }
    /** The kinds of a scene screen's media ({ [id]: 'image' | 'video' }), so the page knows what element to draw. */
    async function sceneMedia(o) {
        const out = {};
        for (const id of [o.config?.background, o.config?.inset?.media].filter(Boolean)) {
            const m = media ? await media.get(o.profileId, id).catch(() => null) : null;
            if (m) out[m.id] = m.kind;
        }
        return out;
    }
    // Wave D (#59): a goal's tiers, each marked reached or not (the bar draws them; core/stream-bot/media runs their automations).
    // current null: a real number that is not known (goalNow); the page shows nothing then.
    const goalView = (o, { current, target, youtube }) => {
        const tiers = (Array.isArray(o.config.tiers) ? o.config.tiers : []).filter((t) => Number(t.at) <= target).map((t) => ({ at: Number(t.at), label: String(t.label || ''), reached: current >= Number(t.at) }));
        return { title: o.config.title, current: current === null ? null : Math.round(current * 100) / 100, target, metric: o.config.metric, ...(youtube ? { youtube } : {}), ...(tiers.length ? { tiers } : {}) };
    };
    async function counterValue(o) {
        const v = await store.variableStore.get(o.profileId, 'server', o.config.key).catch(() => null);
        return v == null ? '0' : String(v).slice(0, 60);
    }
    function nowCard(o) {
        let np = null;
        try { np = nowPlaying(o.profileId); } catch { np = null; }
        if (!np?.item) return null;
        const it = np.item;
        return {
            title: String(it.title || '').slice(0, 200), artist: String(it.artist || '').slice(0, 200),
            thumbnail: o.config.showArt && /^https:\/\//.test(String(it.thumbnail || '')) ? String(it.thumbnail) : null,
            requester: o.config.showRequester ? (np.requester || null) : null, durationMs: it.durationMs || null, positionMs: np.positionMs || 0, paused: !!np.paused,
        };
    }
    const nowSig = (c) => (c ? `${c.title}|${c.artist}|${c.requester}|${c.paused}` : '');

    // ── up next (Now playing with "Show up next"): requests waiting, then autoplay ──
    const wantsUpNext = (o) => o?.type === 'nowplaying' && o.config?.showUpNext === true && typeof upNext === 'function';
    const autoKeyOf = (o) => { try { return typeof autoplayKey === 'function' ? String(autoplayKey(o.profileId, o.config.upNextCount) ?? '') : ''; } catch { return ''; } };
    /** The list for this overlay, remembered as sent; null when a newer read started meanwhile or the read failed. */
    async function readUpNext(o) {
        if (!wantsUpNext(o)) { lastUpNext.delete(o.id); lastAuto.delete(o.id); return []; }
        const seq = (upSeq.get(o.id) || 0) + 1;
        upSeq.set(o.id, seq);
        lastAuto.set(o.id, autoKeyOf(o));
        let items;
        try { items = await upNext(o.profileId, o.config.upNextCount, { showRequester: o.config.showRequester !== false }); } catch (err) { log('debug', 'up next failed', { overlayId: o.id, error: err?.message }); return null; }
        if (upSeq.get(o.id) !== seq) return null;
        items = Array.isArray(items) ? items.slice(0, Math.max(1, Math.min(5, Number(o.config.upNextCount) || 3))) : [];
        lastUpNext.set(o.id, JSON.stringify(items));
        return items;
    }
    /** Read the list again and send it to the overlay's pages when it changed. → whether a frame went out */
    async function pushUpNext(e) {
        if (!wantsUpNext(e.overlay)) return false;
        const before = lastUpNext.get(e.overlay.id);
        const items = await readUpNext(e.overlay);
        if (items == null || JSON.stringify(items) === before) return false;
        sendAll(e, 'upnext', { items });
        return true;
    }
    async function onQueueChanged(profileId) {
        for (const e of forProfile(profileId)) {
            if (wantsUpNext(e.overlay)) await pushUpNext(e).catch((err) => log('warn', 'up next update failed', { overlayId: e.overlay.id, error: err?.message }));
        }
    }

    // ── connections ──
    async function attach(overlay, client, { preview = false } = {}) {
        let e = entries.get(overlay.id);
        if (!e) { e = { overlay, clients: new Set() }; entries.set(overlay.id, e); }
        e.overlay = overlay;
        client.preview = !!preview;
        if (e.clients.size >= L.clientsPerOverlay) {
            const oldest = e.clients.values().next().value;
            e.clients.delete(oldest);
            try { oldest.close(); } catch { /* gone */ }
        }
        e.clients.add(client);
        client.send('hello', { ...pageConfig(overlay), state: await initialState(overlay), preview: !!preview });
        if (!preview) ostore.touch(overlay.id).catch(() => {});
        if (overlay.type === 'nowplaying') lastNow.set(overlay.id, nowSig(nowCard(overlay)));
        // Queued actions go to a page open in OBS; a dashboard preview does not take them off the queue.
        if (!preview) flushQueued(e, client).catch((err) => log('warn', 'queue flush failed', { error: err?.message }));
        callAll('onAttach', e, client, { preview: !!preview });
        return () => {
            e.clients.delete(client);
            if (!e.clients.size && entries.get(overlay.id) === e) entries.delete(overlay.id);
        };
    }

    function isConnected(profileId, capability = null) {
        const types = capability ? new Set(typesFor(capability)) : null;
        return forProfile(profileId).some((e) => live(e) > 0 && (!types || types.has(e.overlay.type)));
    }

    // ── dispatch (overlay.alert, overlay.text, overlay.media) ──
    /** Which open overlays carry out an action: the chosen one, else Text and media overlays, else the alert box. */
    function targetsFor(profileId, capability, params) {
        const types = new Set(typesFor(capability || 'show'));
        // 2026-12-11: an alert (picture and text, queued) may also go to a Text and media overlay, but only when chosen.
        if (capability === 'alert' && params?.overlay) types.add('canvas');
        const open = forProfile(profileId).filter((e) => types.has(e.overlay.type));
        const chosen = params?.overlay ? Number(params.overlay) : null;
        if (chosen) return open.filter((e) => e.overlay.id === chosen);
        if (capability === 'alert') return open.filter((e) => e.overlay.type === 'alerts');
        const canvas = open.filter((e) => e.overlay.type === 'canvas');
        return canvas.length ? canvas : open.filter((e) => e.overlay.type === 'alerts');
    }

    /** A file in the profile's media by its id or its name (any case), or null. */
    async function mediaNamed(profileId, name) {
        const want = String(name || '').trim().toLowerCase();
        if (!want || !media) return null;
        const list = await media.list(profileId);
        return list.find((x) => x.id === want) || list.find((x) => x.name.toLowerCase() === want) || null;
    }

    async function frameFor(profileId, d) {
        const p = { ...(d.params || {}) };
        if (d.actionType === 'overlay.media') {
            const m = await mediaNamed(profileId, p.media);
            if (!m) return { error: `no image or video called "${String(p.media).slice(0, 60)}" in your media` };
            p.media = { kind: m.kind, src: `media/${m.id}` };
        }
        if (d.actionType === 'overlay.alert') {
            p.title = String(p.title || '').slice(0, 300);
            p.message = String(p.message || '').slice(0, 500);
            // The picture is optional: a name with no file still shows the text (a missing picture should not hide the alert).
            if (p.media) {
                const m = await mediaNamed(profileId, p.media);
                if (m) p.media = { kind: m.kind, src: `media/${m.id}` };
                else { log('info', 'alert picture not in media', { profileId }); delete p.media; }
            }
            if (p.highlight) p.highlight = String(p.highlight).slice(0, 120);
        }
        if (d.actionType === 'overlay.text') p.text = String(p.text || '').slice(0, 500);
        delete p.overlay;
        return { frame: { id: d.id, action: d.actionType, params: p } };
    }

    async function dispatch(d) {
        const id = `d_${crypto.randomBytes(12).toString('hex')}`;
        const ttl = Math.max(0, Number(d.queueSeconds) || 0) * 1000;
        const targets = targetsFor(d.profileId, d.capability, d.params).filter((e) => e.clients.size);
        const record = { id, profileId: d.profileId, runId: d.runId ?? null, target: 'overlay', capability: d.capability || null, actionType: d.actionType, params: d.params || {} };
        // Only a page open in OBS counts; a dashboard preview also shows it, but alone it does not take it off the queue.
        if (!targets.some((e) => live(e) > 0)) {
            if (!ttl) { await store.insertDispatch({ ...record, status: 'expired', expiresAt: new Date(now()) }); return { id, status: 'none', devices: 0 }; }
            await store.insertDispatch({ ...record, status: 'queued', expiresAt: new Date(now() + ttl) });
            return { id, status: 'queued', devices: 0 };
        }
        const built = await frameFor(d.profileId, { ...d, id });
        if (built.error) {
            await store.insertDispatch({ ...record, status: 'failed', expiresAt: new Date(now()) });
            await store.updateDispatch(id, { status: 'failed', error: built.error }).catch(() => {});
            return { id, status: 'none', devices: 0, error: built.error };
        }
        await store.insertDispatch({ ...record, status: 'sent', expiresAt: new Date(now() + Math.max(ttl, 30_000)) });
        let n = 0;
        for (const e of targets) n += sendAll(e, 'action', built.frame) ? 1 : 0;
        await store.updateDispatch(id, { status: 'sent', attempts: 1, sentAt: new Date(now()) }).catch(() => {});
        return { id, status: n ? 'sent' : 'queued', devices: n };
    }

    async function flushQueued(e, client) {
        const rows = await store.queuedDispatches(e.overlay.profileId, 'overlay', new Date(now()));
        const types = overlayType(e.overlay.type)?.capabilities || [];
        for (const r of rows) {
            if (r.capability && !types.includes(r.capability)) continue;
            const t = targetsFor(e.overlay.profileId, r.capability, r.params);
            if (!t.includes(e)) continue;
            const built = await frameFor(e.overlay.profileId, { ...r, id: r.id });
            if (built.error) { await store.updateDispatch(r.id, { status: 'failed', error: built.error }).catch(() => {}); continue; }
            client.send('action', built.frame);
            await store.updateDispatch(r.id, { status: 'sent', attempts: (r.attempts || 0) + 1, sentAt: new Date(now()) }).catch(() => {});
        }
    }

    async function report(overlay, body = {}) {
        const id = String(body.dispatchId || '');
        if (!/^d_[0-9a-f]{24}$/.test(id)) return 'ignored';
        const row = await store.getDispatch(id).catch(() => null);
        if (!row || row.profileId !== overlay.profileId || row.target !== 'overlay' || !['sent', 'queued'].includes(row.status)) return 'ignored';
        await store.updateDispatch(id, body.ok === false
            ? { status: 'failed', ackedAt: new Date(now()), error: String(body.error || 'the overlay could not show it').slice(0, 200) }
            : { status: 'acked', ackedAt: new Date(now()), result: { overlayId: overlay.id }, error: null });
        return 'ok';
    }

    // ── alerts ──
    async function renderText(template, ev, profileId) {
        if (!template) return '';
        try {
            const out = render ? await render(String(template), { ev, profileId, automationId: 0 }) : String(template);
            return String(out || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        } catch (err) {
            log('debug', 'alert text failed', { error: err?.message });
            return String(template).slice(0, 300);
        }
    }
    /** The viewer's own words, as shown under an alert: no cheermotes (Cheer100), no control characters, 300 at most. */
    function viewerMessage(ev) {
        let m = String(ev?.message || '');
        if (ev?.type === 'cheer' || ev?.type === 'bits.used') m = m.replace(/(^|\s)[A-Za-z]+\d+(?=\s|$)/g, ' ');
        return m.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
    }
    function speakable(text) {
        return String(text || '').replace(/https?:\/\/\S+/gi, 'a link').replace(/<[^<>]{0,40}>/g, ' ').replace(/[<>{}[\]\\|`~^]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.ttsChars);
    }

    function queueTts(o, text) {
        if (!synthesize || !text) return null;
        const t = now();
        for (const [k, v] of tts) if (t - v.at > L.ttsTtlMs) tts.delete(k);
        const mine = [...tts.values()].filter((v) => v.overlayId === o.id && !v.buffer).length;
        if (mine >= L.ttsPending) return null;
        while (tts.size >= L.ttsCache) tts.delete(tts.keys().next().value);
        const id = crypto.randomBytes(9).toString('base64url');
        const item = { overlayId: o.id, at: t, buffer: null, promise: null };
        // the profile's owner: a voice trained from a real person reads alert messages only in its owner's profile (opt-in)
        item.promise = Promise.resolve().then(async () => synthesize(text, o.config.general.ttsVoice || null,
            { profileOwnerId: (await store?.getProfile?.(o.profileId).catch(() => null))?.ownerDiscordId || null })).then((buf) => {
            item.buffer = Buffer.isBuffer(buf) && buf.length ? buf : null;
            return item.buffer;
        }).catch((err) => { log('warn', 'read aloud failed', { error: err?.message }); return null; });
        tts.set(id, item);
        return id;
    }

    async function ttsAudio(overlay, id) {
        const item = tts.get(String(id || ''));
        if (!item || item.overlayId !== overlay.id) return null;
        if (item.buffer) return item.buffer;
        let timer;
        const r = await Promise.race([item.promise, new Promise((res) => { timer = setTimeout(() => res(null), L.ttsWaitMs); timer.unref?.(); })]);
        clearTimeout(timer);
        return r;
    }

    async function buildAlert(o, key, ev, { test = false, replay = false, noTts = false } = {}) {
        const a = o.config.alerts?.[key];
        if (!a) return null;
        const amount = alertAmount(key, ev);
        const v = pickVariation(a, amount, { message: typeof ev?.message === 'string' ? ev.message : '', rand: random });
        const g = o.config.general;
        const out = {
            id: crypto.randomBytes(6).toString('hex'), key, label: ALERT_KINDS[key].label, test, replay: !!replay,
            layout: v.layout, animation: v.animation, exit: v.exitAnimation || 'fadeup', durationMs: Number(v.durationMs) || a.durationMs,
            // Studio Web (2026-11-22): this alert's own font and colours (null: the box's)
            fontCss: v.font && FONTS[v.font] ? FONTS[v.font].css : null,
            textColor: a.ownColors ? a.textColor : null, accentColor: a.ownColors ? a.accentColor : null,
            mediaScale: Number(a.mediaScale) || 100, textDelayMs: Number(a.textDelayMs) || 0,
            title: await renderText(v.message, ev, o.profileId), name: ev.user?.name ? String(ev.user.name).slice(0, 60) : null,
            detail: v.detail ? await renderText(v.detail, ev, o.profileId) : '', message: v.showMessage ? viewerMessage(ev) : '',
            media: null, sound: null, tts: null, variation: v.variation,
        };
        if (v.media && media) {
            const m = await media.get(o.profileId, v.media).catch(() => null);
            if (m) out.media = { kind: m.kind, src: `media/${m.id}` };
        }
        if (v.sound && sounds) {
            const s = await sounds.get(o.profileId, v.sound).catch(() => null);
            if (s) out.sound = { src: `sound/${s.id}`, volume: a.volume };
        }
        out.amount = Number.isFinite(Number(amount)) ? Number(amount) : null;
        if (!noTts && a.tts && amount >= (Number(a.ttsMin) || 0)) {
            const words = speakable(viewerMessage(ev));
            const ttsId = words ? queueTts(o, words) : null;
            if (ttsId) out.tts = { src: `tts/${ttsId}`, volume: g.ttsVolume };
        }
        return out;
    }

    async function alertTo(e, key, ev, opts) {
        const alert = await buildAlert(e.overlay, key, ev, opts);
        return alert ? sendAll(e, 'alert', alert) : 0;
    }

    async function testAlert(profileId, overlayId, key, amount = null) {
        const e = entries.get(Number(overlayId));
        if (!e || e.overlay.profileId !== Number(profileId) || e.overlay.type !== 'alerts' || !ALERT_KINDS[key]) return { sent: 0 };
        const ev = sampleFor(key, amount == null || amount === '' || !Number.isFinite(Number(amount)) ? null : Number(amount));
        return { sent: await alertTo(e, key, ev, { test: true }) };
    }

    /**
     * Studio Web: show a stored event's alert again on the profile's open alert boxes (Replay on the activity feed). Goals,
     * jars and every other widget are left alone: only the alert is drawn again, marked replay. { sent, reason? }
     */
    async function replayAlert(profileId, ev) {
        if (!ev || typeof ev !== 'object') return { sent: 0, reason: 'no_event' };
        const live = { ...ev, test: false };
        let sent = 0;
        let open = 0;
        let matched = false;
        for (const e of forProfile(Number(profileId))) {
            if (e.overlay.type !== 'alerts') continue;
            open++;
            const key = alertKeyFor(live, e.overlay.config.general);
            if (!key || !e.overlay.config.alerts[key]?.enabled) continue;
            matched = true;
            sent += await alertTo(e, key, ev, { replay: true });
        }
        // not_open: no alert box is open (in OBS or a preview); no_alert: the open ones have this alert switched off or none for it
        return { sent, ...(sent ? {} : { reason: !open || matched ? 'not_open' : 'no_alert' }) };
    }

    /**
     * The alert editor's Preview with unsaved settings: the alert `key` built from `config` (already validated) with an
     * invented event, never sent anywhere (the dashboard hands it to its own preview frame). Nothing is read aloud.
     */
    async function previewAlert(overlay, config, key, amount = null) {
        if (!overlay || overlay.type !== 'alerts' || !ALERT_KINDS[key] || !config?.alerts?.[key]) return null;
        const ev = sampleFor(key, amount == null || amount === '' || !Number.isFinite(Number(amount)) ? null : Number(amount));
        const alert = await buildAlert({ ...overlay, config }, key, ev, { test: true, noTts: true });
        const look = pageConfig({ ...overlay, config }).config.general;
        return { alert, general: look };
    }

    // ── goals ──
    async function goalsFor(profileId) {
        const hit = goals.get(profileId);
        if (hit && now() - hit.at < L.goalCacheMs) return hit.list;
        const alone = await youtubeAlone(profileId);
        // A progress change still waiting to be written is newer than the stored one: keep it. So is a number read since (state.read).
        const list = (await ostore.list(profileId)).filter((o) => o.type === 'goal').map((o) => {
            const old = (hit?.list || []).find((g) => g.id === o.id);
            const state = { ...(old && goalWrites.has(o.id) ? old.state : o.state) };
            const { metric } = o.config;
            state.read = GOAL_READS[metric] ? [old?.state.read, o.state?.read].find((r) => r?.metric === metric) || { metric, current: null } : o.state?.read;
            return { id: o.id, config: o.config, state, alone, ...goalNow({ config: o.config, state, alone }) };
        });
        goals.set(profileId, { at: now(), list });
        return list;
    }
    function persistGoal(profileId, g) {
        if (goalWrites.has(g.id)) return;
        const t = setTimeout(() => {
            goalWrites.delete(g.id);
            // YouTube's number stays in memory: its rules limit storing it
            ostore.setState(profileId, g.id, { ...g.state, read: g.state.read?.metric === 'all_youtube' ? undefined : g.state.read, updatedAt: new Date(now()).toISOString() }).catch((err) => log('warn', 'goal write failed', { error: err?.message }));
        }, L.goalWriteMs);
        t.unref?.();
        goalWrites.set(g.id, t);
    }
    function pushGoal(g) {
        const e = entries.get(g.id);
        if (e) sendAll(e, 'goal', goalView(e.overlay, g));
    }
    /** The new number of a goal: stored, shown on its overlay and on labels; `before` for its tiers (core/stream-bot/media). */
    async function goalMoved(profileId, g, before) {
        Object.assign(g, goalNow(g));
        const e = entries.get(g.id);
        if (e) e.overlay = { ...e.overlay, state: g.state };
        persistGoal(profileId, g);
        pushGoal(g);
        await pushGoalLabels(profileId);
        if (before != null && g.current != null) callAll('onGoal', profileId, { id: g.id, config: { ...g.config, target: g.target }, current: g.current }, before);   // Wave D: goal tiers
    }
    /**
     * A goal that shows a real number: what its platform says (`counted`: an event added to that until the next read). The first number of a
     * goal runs no tiers, and a tier runs once, also when followers leave and come back (`best`).
     */
    async function goalRead(profileId, overlayId, { current, target = null, ref = null, parts = null }, { counted = false } = {}) {
        const g = (await goalsFor(Number(profileId))).find((x) => x.id === Number(overlayId));
        const was = g?.state.read;
        if (!was || !GOAL_READS[g.config.metric]) return;
        const same = was.current != null && (was.ref ?? null) === ref;
        // the platform can be a few minutes behind an event that was counted here
        if (!counted && same && current != null && current < was.current && now() - (was.countedAt || 0) < 3 * 60_000) return;
        const best = same ? was.best ?? was.current : null;
        g.state.read = { metric: g.config.metric, current, target, ref, parts: parts || was.parts, best: current == null ? null : Math.max(best ?? current, current), countedAt: counted ? now() : was.countedAt };
        if (was.current === current && (was.target ?? null) === target && (was.ref ?? null) === ref) return;
        await goalMoved(Number(profileId), g, best);
    }
    async function changeGoal(profileId, overlayId, mode, n) {
        const list = await goalsFor(Number(profileId));
        const g = list.find((x) => x.id === Number(overlayId));
        if (!g) return { ok: false, error: 'that goal overlay no longer exists' };
        if (GOAL_READS[g.config.metric]) return { ok: false, error: 'this goal shows your real number, so it cannot be changed by hand. Choose what it counts in its settings' };
        const before = g.current;
        if (g.alone || (mode === 'set' && n === 0)) g.state.youtube = 0;   // alone: it is in `before`; and "Start again at 0" is for both
        g.state.current = Math.round(Math.max(0, Math.min(1e12, mode === 'set' ? n : before + n)) * 100) / 100;
        await goalMoved(Number(profileId), g, before);
        return { ok: true, current: g.current, target: g.config.target, youtube: g.youtube };
    }
    /** YouTube's part of a counted goal is kept for itself: goalNow() says where it shows. */
    async function countYouTube(profileId, g, n) {
        const before = g.current;
        g.state.youtube = Math.round(((Number(g.state.youtube) || 0) + n) * 100) / 100;
        await goalMoved(profileId, g, before);
    }

    // ── the live feed ──
    async function onEvent(profileId, ev) {
        if (!ev || typeof ev !== 'object') return;
        const pid = Number(profileId);
        if (GOAL_TYPES.has(ev.type) && !ev.test) {
            try {
                for (const g of await goalsFor(pid)) {
                    if (g.config.metric === 'manual') continue;
                    const inc = goalIncrement(g.config.metric, ev);
                    if (inc && ev.platform === 'youtube' && g.config.metric !== 'members') await countYouTube(pid, g, inc);
                    else if (inc && !GOAL_READS[g.config.metric]) await changeGoal(pid, g.id, 'add', inc);
                    else if (inc && g.current != null) await goalRead(pid, g.id, { ...g.state.read, current: g.current + inc }, { counted: true });
                }
            } catch (err) { log('warn', 'goal update failed', { error: err?.message }); }
        }
        // Widget state that lives whether or not a page is open: tip jars, the hype train, polls, labels, moderators.
        if (!ev.test) {
            try {
                if (JAR_TYPES.has(ev.type)) for (const j of await jarsFor(pid)) { const amt = jarAmount(j.config, ev); if (amt) await addToJar(pid, j, amt, ev); }
                if (ev.type === 'stream.online') {
                    for (const j of await jarsFor(pid)) if (j.config.resetOnLive && (j.total || j.youtube)) await emptyJar(pid, j);
                    mods.delete(pid);
                }
                if (ev.type.startsWith('hype_train.')) hype.set(pid, hypeView(ev));
                if (ev.type.startsWith('poll.') || ev.type.startsWith('prediction.')) notePoll(pid, ev);
                if (LABEL_TYPES.has(ev.type)) labelCache.delete(pid);
                await extra.onEvent(pid, ev);   // Stream Boss
            } catch (err) { log('warn', 'widget update failed', { type: ev.type, error: err?.message }); }
        }
        callAll('onEvent', pid, ev);   // wave 4b plugins (Leaderboard refresh, Custom widget feed)
        const open = forProfile(pid);
        if (!open.length) return;
        for (const e of open) {
            const o = e.overlay;
            try {
                switch (o.type) {
                    case 'alerts': {
                        const key = alertKeyFor(ev, o.config.general);
                        if (key && o.config.alerts[key]?.enabled) await alertTo(e, key, ev);
                        break;
                    }
                    case 'events':
                        if (!ev.test && o.config.types.includes(ev.type)) sendAll(e, 'event', eventItem(ev));
                        break;
                    case 'counter':
                        if (ev.type === 'variable.changed' && ev.metadata?.scope === 'channel' && String(ev.metadata.key) === o.config.key) {
                            sendAll(e, 'counter', { value: String(ev.metadata.value ?? '').slice(0, 60) });
                        }
                        break;
                    case 'nowplaying':
                        if (ev.type === 'music.song_changed') {
                            const c = nowCard(o); lastNow.set(o.id, nowSig(c)); sendAll(e, 'nowplaying', { now: c });
                            await pushUpNext(e);   // the request that started leaves the list, autoplay moved on
                        }
                        break;
                    case 'train': {
                        if (ev.test) break;
                        const inc = o.config.showSubTrain ? trainIncrement(ev) : 0;
                        if (inc) { const sub = await bumpTrain(o, ev, inc); if (sub) sendAll(e, 'train', { sub }); }
                        if (o.config.showHype && ev.type.startsWith('hype_train.')) sendAll(e, 'train', { hype: hype.get(pid) });
                        break;
                    }
                    case 'poll':
                        if (!ev.test && (ev.type.startsWith('poll.') || ev.type.startsWith('prediction.'))) sendAll(e, 'poll', pollState(pid));
                        break;
                    case 'labels':
                        if (!ev.test && LABEL_TYPES.has(ev.type)) sendAll(e, 'labels', { values: await labelValues(o) });
                        break;
                    default: break;
                }
            } catch (err) { log('warn', 'overlay event failed', { overlayId: o.id, type: ev.type, error: err?.message }); }
        }
    }

    // ── chat ──
    async function profilesFor(platform, channelId) {
        const k = `${platform}:${channelId}`;
        const hit = channelCache.get(k);
        if (hit && now() - hit.at < L.channelCacheMs) return hit.profiles;
        const profiles = (await store.profilesForChannel(platform, channelId)).map((p) => p.profileId);
        if (channelCache.size > 5000) channelCache.clear();
        channelCache.set(k, { at: now(), profiles });
        return profiles;
    }
    const CHAT_USERS = new Set(['chat', 'emotewall']);
    const anyChat = () => [...entries.values()].some((e) => CHAT_USERS.has(e.overlay.type) && e.clients.size);
    const anyModWatch = () => [...entries.values()].some((e) => e.overlay.type === 'credits');

    async function onChat(platform, r) {
        const pluginChat = plugins.some((p) => { try { return !!p.wantsChat?.(); } catch { return false; } });
        if (!r || !(anyChat() || pluginChat || (r.kind === 'message' && anyModWatch()))) return 0;
        let n = 0;
        for (const pid of await profilesFor(platform, r.channelId)) {
            if (r.kind === 'message') {
                const m0 = r.message;
                if (m0.badges?.some((b) => b.role === 'moderator' || b.role === 'broadcaster') && m0.name) {
                    const seen = mods.get(pid) || new Map();
                    if (seen.size < L.modsSeen && !m0.badges.some((b) => b.role === 'broadcaster')) seen.set(String(m0.login || m0.name).toLowerCase(), String(m0.name).slice(0, 40));
                    mods.set(pid, seen);
                }
            }
            if (pluginChat) callAll('onChat', pid, r);   // wave 4b: Custom widgets that asked for chat
            const open = forProfile(pid).filter((e) => CHAT_USERS.has(e.overlay.type));
            if (!open.length) continue;
            let ring = chatRing.get(pid) || [];
            if (r.kind === 'message') {
                // 7TV, BTTV and FFZ emotes of the profile's Twitch channel, read on this server (emotes.js), on every platform's lines.
                let message = r.message;
                if (emotes && open.some((e) => e.overlay.config.thirdParty !== false)) {
                    try { message = { ...message, parts: splitEmotes(message.parts, await emotes.forChannel(await twitchIdOf(pid))) }; } catch { /* plain text then */ }
                }
                ring.push(message);
                if (ring.length > L.chatRing) ring = ring.slice(-L.chatRing);
                for (const e of open) {
                    const c = e.overlay.config;
                    if (e.overlay.type === 'chat') {
                        if (!visibleFor(message, c)) continue;
                        const line = c.thirdParty === false ? r.message : message;
                        sendAll(e, 'chat', c.gifs ? line : withoutGifs(line));
                        n++;
                    } else if (e.overlay.type === 'emotewall' && c.platforms.includes(message.platform)) {
                        const list = message.parts.filter((p) => p.t === 'emote' && p.src && (c.thirdParty || !THIRD_PARTY.test(p.src))).slice(0, c.perMessage).map((p) => p.src);
                        if (list.length) { sendAll(e, 'emotes', { list }); n++; }
                    }
                }
            } else if (r.kind === 'delete') {
                ring = ring.filter((m) => m.id !== r.id);
                for (const e of open) sendAll(e, 'chat_remove', { id: r.id });
            } else if (r.kind === 'clear_user') {
                ring = ring.filter((m) => !(m.platform === r.platform && m.userId === r.userId));
                for (const e of open) sendAll(e, 'chat_remove', { platform: r.platform, userId: r.userId });
            } else if (r.kind === 'clear') {
                ring = ring.filter((m) => m.platform !== platform);
                for (const e of open) sendAll(e, 'chat_remove', { platform, all: true });
            }
            chatRing.set(pid, ring);
        }
        return n;
    }

    // ── settings changed, key regenerated ──
    const staleGoals = (pid) => { for (const m of [goals, jars]) { const hit = m.get(Number(pid)); if (hit) hit.at = 0; } labelCache.delete(Number(pid)); features.delete(Number(pid)); extra.stale(pid); callAll('stale', Number(pid)); };
    async function invalidate(overlayId, { closeAll = false, profileId = null } = {}) {
        if (profileId) staleGoals(profileId);
        const e = entries.get(Number(overlayId));
        if (!e) return;
        staleGoals(e.overlay.profileId);
        if (closeAll) {
            for (const c of e.clients) { try { c.send('gone', {}); c.close(); } catch { /* gone */ } }
            entries.delete(Number(overlayId));
            return;
        }
        const fresh = await ostore.get(e.overlay.profileId, e.overlay.id);
        if (!fresh) return invalidate(overlayId, { closeAll: true });
        e.overlay = fresh;
        sendAll(e, 'config', { ...pageConfig(fresh), state: await initialState(fresh) });
    }

    // ── CertiFried Studio ──
    const otherSources = [];
    async function onStudioRequest(conn, method, params = {}) {
        if (method !== 'overlays.list') throw Object.assign(new Error('Unknown method'), { code: 'unknown_method' });
        const list = await ostore.list(conn.profileId);
        const overlays = [];
        for (const o of list) {
            const key = await ostore.keyOf(conn.profileId, o.id);
            if (!key) continue;
            const t = overlayType(o.type);
            overlays.push({ id: o.id, type: o.type, label: t?.label || o.type, name: o.name, sourceName: t?.sourceName || 'CertiFried Overlay', audio: !!t?.audio,
                url: `${base}/stream/bot/overlay/${o.type}/${key}`, width: 1920, height: 1080 });
        }
        for (const source of params?.others === true ? otherSources : []) {
            try { const o = await source(conn.profileId); if (o) overlays.push(o); } catch (err) { log('warn', 'a source for OBS could not be listed', { error: err?.message }); }
        }
        return { overlays };
    }

    function status(profileId) {
        const out = {};
        for (const e of forProfile(profileId)) out[e.overlay.id] = { online: live(e), previews: e.clients.size - live(e) };
        return out;
    }

    // ── timers: counters that changed without an event (depth guard), now playing that stopped ──
    let ticker = null;
    let counterAt = 0;
    let viewersAt = 0;
    if (timers) {
        ticker = setInterval(() => {
            const t = now();
            callAll('tick');
            for (const e of entries.values()) {
                if (!e.clients.size) continue;
                if (e.overlay.type === 'nowplaying') {
                    const c = nowCard(e.overlay);
                    const sig = nowSig(c);
                    if (sig !== lastNow.get(e.overlay.id)) { lastNow.set(e.overlay.id, sig); sendAll(e, 'nowplaying', { now: c }); }
                    // autoplay found radio songs or loaded a Spotify list: read the up next list again (player state, no Spotify)
                    if (wantsUpNext(e.overlay) && autoKeyOf(e.overlay) !== lastAuto.get(e.overlay.id)) pushUpNext(e).catch(() => {});
                }
            }
            if (t - viewersAt >= L.viewersMs) {
                viewersAt = t;
                const pids = new Set([...entries.values()].filter((e) => e.clients.size && e.overlay.type === 'viewers').map((e) => e.overlay.profileId));
                for (const pid of pids) {
                    countsFor(pid).then((counts) => {
                        for (const e of entries.values()) {
                            if (e.overlay.profileId !== pid || e.overlay.type !== 'viewers' || !e.clients.size) continue;
                            const sig = JSON.stringify(counts);
                            if (sig !== lastViewers.get(e.overlay.id)) { lastViewers.set(e.overlay.id, sig); sendAll(e, 'viewers', { counts }); }
                        }
                    }).catch(() => {});
                }
            }
            if (t - counterAt >= L.counterRefreshMs) {
                counterAt = t;
                for (const e of entries.values()) if (e.clients.size && e.overlay.type === 'counter') counterValue(e.overlay).then((value) => sendAll(e, 'counter', { value })).catch(() => {});
            }
        }, L.nowPlayingMs);
        ticker.unref?.();
    }

    return {
        attach, isConnected, dispatch, report, onEvent, onChat, testAlert, replayAlert, previewAlert, changeGoal, goalsOf: goalsFor, goalRead, invalidate, onStudioRequest, addObsSource: (fn) => { otherSources.push(fn); }, ttsAudio, status, labelsSnapshot,
        testWidget, chatPoll, resetJar, labelValues, labelText, pollState, onHeart, onQueueChanged,
        resetBoss: (profileId, overlayId) => extra.reset(profileId, overlayId),
        pageConfig, buildAlert, images,
        use(plugin) {
            if (!plugin || typeof plugin !== 'object') return null;
            plugins.push(plugin);
            try { plugin.bind?.({ forProfile, all: () => [...entries.values()], sendAll, invalidate, entry: (id) => entries.get(Number(id)) || null }); } catch (err) { log('warn', 'plugin bind failed', { error: err?.message }); }
            return plugin;
        },
        close() {
            if (ticker) clearInterval(ticker);
            callAll('stop');
            for (const t of goalWrites.values()) clearTimeout(t);
            goalWrites.clear();
            for (const e of entries.values()) for (const c of e.clients) { try { c.close(); } catch { /* gone */ } }
            entries.clear();
        },
        _state: { entries, chatRing, tts, goals, jars, trains, hype, polls, mods },
    };
}

/** Config a stored overlay row would have after a save (exported for the dashboard's preview of unsaved settings). */
export const effectiveConfig = (type, config) => withDefaults(type, config);

export default { createOverlayService, SERVICE_LIMITS };
