/*
 * Wave D: the overlay service plugin (overlays/service.js use()) for the eight Wave D overlay types. Frames go to the pages as
 * 'ext' and are drawn by public/js/stream-bot-overlay-media.js. Nothing here reads or stores viewer data beyond the chat line in
 * hand (an emote picture, a word for the word vote).
 *
 *   createMediaOverlays({ clipSource, videos, weather, steam, words, emotes, twitchIdOf, now, rand, logger })
 *     plugin                       the object given to service.use(): types, bind, pageConfig, initialState, wantsChat, onChat,
 *                                  onEvent, onGoal, test, tick, stale
 *     playClip(pid, clip, { reason, line, overlayId })   a clip on the profile's open Clip players: 'shoutout' goes to players with
 *                                  shoutouts on, 'replay' to players with replays on, 'manual' to all (or the chosen one) → pages reached
 *     showGif(pid, gif)            a GIF on the open GIF overlays → pages reached
 *     burst(pid, { names, count, overlayId })   an emote explosion (names: emotes chat used lately, or any recent ones) → pages reached
 *     pushWords(pid)               the word vote's ranking to the open Top words overlays
 *     recentEmotes(pid)            emotes seen in chat lately: [{ name, src }]
 *
 * Tested in tests/wave-d-plugin.test.js against a fake overlay service.
 */
import { rotationList, pickShoutoutClip } from './clips.js';
import { createComboTracker, tierView } from './detectors.js';
import { splitEmotes } from '../overlays/emotes.js';

export const MEDIA_TYPES = Object.freeze(['clips', 'vods', 'emoterain', 'gif', 'weather', 'steam', 'topwords', 'socials']);
const THIRD_PARTY = /^img\/(7tv|bttv|ffz)-emote\//;
const EMOTE_SRC = /^img\/(tw|kick|7tv|bttv|ffz)-emote\/[A-Za-z0-9_-]{1,80}$/;
const REFRESH = Object.freeze({ weatherMs: 10 * 60_000, steamMs: 60_000, clipsMs: 30 * 60_000, vodsMs: 60 * 60_000 });

export const SAMPLES = Object.freeze({
    weather: { place: 'Maple Hollow', temp: 18, feels: 17, humidity: 60, wind: 12, unit: '°C', windUnit: 'km/h', words: 'Partly cloudy', icon: 'partly', timeZone: 'Europe/London', test: true },
    steam: { appId: '0', game: 'A game', total: 40, unlocked: 13, percent: 32.5, recent: [{ id: 'test', name: 'First steps', description: 'Finish the first level.', icon: null, at: 0 }], latestAt: 0, test: true },
    words: { open: true, words: [{ word: 'cozy', count: 12 }, { word: 'spooky', count: 9 }, { word: 'chaos', count: 4 }], voters: 25, endsAt: null, test: true },
});

export function createMediaOverlays({ clipSource = null, videos = null, weather = null, steam = null, words = null, emotes = null, twitchIdOf = async () => null,
    now = () => Date.now(), rand = Math.random, logger = null } = {}) {
    let svc = null;
    const log = (msg, meta) => { try { logger?.debug?.(`[StreamBotMedia] ${msg}`, meta); } catch { /* ignore */ } };
    const combos = createComboTracker({ now });
    const recent = new Map();     // pid -> [{ name, src }] emotes seen in chat lately (newest last)
    const refreshed = new Map();  // overlayId -> { weather, steam, clips, vods } last refresh times
    const steamSeen = new Map();  // overlayId -> latest unlock time already shown
    const open = (pid, type) => (svc ? svc.forProfile(pid).filter((e) => e.overlay.type === type && e.clients.size) : []);
    const send = (e, data) => (svc ? svc.sendAll(e, 'ext', data) : 0);
    const stamp = (id, k) => { const r = refreshed.get(id) || {}; r[k] = now(); refreshed.set(id, r); if (refreshed.size > 5000) refreshed.delete(refreshed.keys().next().value); };
    const due = (id, k, ms) => now() - ((refreshed.get(id) || {})[k] || 0) >= ms;

    async function rotationFor(o) {
        if (!o.config?.rotation || !clipSource) return [];
        const tid = await twitchIdOf(o.profileId);
        if (!tid) return [];
        const list = await clipSource.own(tid, { days: o.config.rotationDays, count: 100 }).catch(() => []);
        return rotationList(list, { source: o.config.rotationSource, count: o.config.rotationCount, rand }).map(slim);
    }
    async function videosFor(o) {
        if (!videos) return [];
        const tid = await twitchIdOf(o.profileId);
        if (!tid) return [];
        let list = await videos(tid, { type: o.config.source, count: 50 }).catch(() => []);
        if (o.config.order === 'views') list = [...list].sort((a, b) => b.views - a.views);
        else if (o.config.order === 'random') { list = [...list]; for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Number(rand()) * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } }
        return list.slice(0, o.config.count).map((v) => ({ id: v.id, title: v.title, durationSec: v.durationSec, createdAt: v.createdAt }));
    }
    async function steamFor(o) {
        if (!steam) return { error: 'Steam is not set up on this server.' };
        if (!o.config?.steamId) return { error: 'Add your Steam ID in this overlay\'s settings.' };
        return steam.progress({ steamId: o.config.steamId, appId: o.config.appId, recent: o.config.recent }).catch(() => ({ error: 'Steam did not answer. It tries again in a minute.' }));
    }
    function slim(c) { return { id: c.id, title: c.title, name: c.broadcasterName || '', creator: c.creatorName || '', durationSec: c.durationSec, views: c.views, featured: !!c.featured }; }
    function noteEmotes(pid, parts) {
        const list = recent.get(pid) || [];
        for (const p of parts) {
            if (p?.t !== 'emote' || !EMOTE_SRC.test(String(p.src || ''))) continue;
            const i = list.findIndex((x) => x.src === p.src);
            if (i >= 0) list.splice(i, 1);
            list.push({ name: String(p.alt || '').slice(0, 60), src: p.src });
        }
        while (list.length > 40) list.shift();
        recent.set(pid, list);
        if (recent.size > 5000) recent.delete(recent.keys().next().value);
    }

    const plugin = {
        types: MEDIA_TYPES,
        bind(service) { svc = service; },
        pageConfig(o, cfg) {
            if (o.type === 'steam') { cfg.hasSteamId = !!o.config?.steamId; delete cfg.steamId; }
            if (o.type === 'weather') { delete cfg.lat; delete cfg.lon; }
        },
        async initialState(o) {
            switch (o.type) {
                case 'clips': stamp(o.id, 'clips'); return { rotation: await rotationFor(o) };
                case 'vods': stamp(o.id, 'vods'); return { videos: await videosFor(o) };
                case 'weather': stamp(o.id, 'weather'); return { weather: weather ? await weather.current(o.config).catch(() => ({ error: 'The weather service did not answer.' })) : { error: 'Weather is not loaded.' } };
                case 'steam': { stamp(o.id, 'steam'); const s = await steamFor(o); if (s?.latestAt) steamSeen.set(o.id, s.latestAt); return { steam: s }; }
                case 'topwords': return { words: words ? words.view(o.profileId, o.config.count) : { open: false, words: [] } };
                case 'emoterain': return { recent: (recent.get(o.profileId) || []).slice(-12).map((x) => x.src) };
                default: return {};
            }
        },
        wantsChat() { return !!svc && svc.all().some((e) => e.overlay.type === 'emoterain' && e.clients.size); },
        async onChat(pid, r) {
            if (!r || r.kind !== 'message') return;
            const list = open(pid, 'emoterain');
            if (!list.length) return;
            let parts = Array.isArray(r.message?.parts) ? r.message.parts : [];
            if (emotes && list.some((e) => e.overlay.config.thirdParty)) {
                try { parts = splitEmotes(parts, await emotes.forChannel(await twitchIdOf(pid))); } catch { /* native emotes only */ }
            }
            noteEmotes(pid, parts);
            for (const e of list) {
                const c = e.overlay.config;
                if (!c.platforms.includes(r.message.platform)) continue;
                const em = parts.filter((p) => p.t === 'emote' && EMOTE_SRC.test(String(p.src || '')) && (c.thirdParty || !THIRD_PARTY.test(p.src)));
                if (!em.length) continue;
                if (c.fromChat && c.mode !== 'burst') send(e, { rain: em.slice(0, c.perMessage).map((p) => p.src) });
                if (c.comboCount >= 2) {
                    for (const p of new Set(em.map((x) => x.src))) {
                        if (combos.add(`${e.overlay.id}`, p, { count: c.comboCount, sec: c.comboSec })) send(e, { burst: { list: [p], count: c.burstCount } });
                    }
                }
            }
        },
        onEvent(pid, ev) {
            if (!ev || ev.test) return;
            for (const e of open(pid, 'emoterain')) {
                if (!(e.overlay.config.burstOn || []).includes(ev.type)) continue;
                send(e, { burst: { list: (recent.get(pid) || []).slice(-8).map((x) => x.src), count: e.overlay.config.burstCount, reason: ev.type } });
            }
        },
        test(o) {
            switch (o.type) {
                case 'clips': return { play: { id: null, test: true, title: 'A clip plays here', name: 'MapleFan_88', reason: 'shoutout', line: String(o.config.shoutoutLine || '').replace(/\{name\}/g, 'MapleFan_88'), durationSec: 8, maxSec: 8 } };
                case 'vods': return { test: true };
                case 'emoterain': return { burst: { list: (recent.get(o.profileId) || []).slice(-8).map((x) => x.src), count: o.config.burstCount, test: true } };
                case 'gif': return { gif: { id: null, test: true, name: 'MapleFan_88', words: 'happy dance', durationSec: o.config.durationSec } };
                case 'weather': return { weather: SAMPLES.weather };
                case 'steam': return { steam: SAMPLES.steam, unlocked: SAMPLES.steam.recent.slice(0, 1) };
                case 'topwords': return { words: SAMPLES.words };
                default: return { flash: true };
            }
        },
        /** Every 5 s from the service: weather every 10 minutes, Steam every minute, clip and video lists every 30 to 60 minutes. */
        tick() {
            if (!svc) return;
            for (const e of svc.all()) {
                if (!e.clients.size) continue;
                const o = e.overlay;
                if (o.type === 'weather' && weather && due(o.id, 'weather', REFRESH.weatherMs)) {
                    stamp(o.id, 'weather');
                    weather.current(o.config).then((w) => send(e, { weather: w })).catch(() => {});
                } else if (o.type === 'steam' && due(o.id, 'steam', REFRESH.steamMs)) {
                    stamp(o.id, 'steam');
                    steamFor(o).then((s) => {
                        const seen = steamSeen.get(o.id) || 0;
                        const fresh = s && !s.error && seen ? (s.recent || []).filter((a) => a.at > seen) : [];
                        if (s?.latestAt) steamSeen.set(o.id, Math.max(seen, s.latestAt));
                        send(e, { steam: s, unlocked: fresh });
                    }).catch(() => {});
                } else if (o.type === 'clips' && o.config.rotation && due(o.id, 'clips', REFRESH.clipsMs)) {
                    stamp(o.id, 'clips');
                    rotationFor(o).then((rotation) => send(e, { rotation })).catch(() => {});
                } else if (o.type === 'vods' && due(o.id, 'vods', REFRESH.vodsMs)) {
                    stamp(o.id, 'vods');
                    videosFor(o).then((v) => send(e, { videos: v })).catch(() => {});
                }
            }
        },
        stale() { /* settings saved: initialState runs again for the open pages */ },
    };

    return {
        plugin,
        playClip(pid, clip, { reason = 'manual', line = '', overlayId = null } = {}) {
            if (!clip) return 0;
            let n = 0;
            for (const e of open(pid, 'clips')) {
                const c = e.overlay.config;
                if (overlayId && e.overlay.id !== Number(overlayId)) continue;
                if (reason === 'shoutout' && !c.shoutouts) continue;
                if (reason === 'replay' && !c.replays) continue;
                n += send(e, { play: { ...slim(clip), reason, line: String(line || '').slice(0, 120), maxSec: c.maxSec } }) ? 1 : 0;
            }
            return n;
        },
        showGif(pid, gif) {
            let n = 0;
            for (const e of open(pid, 'gif')) n += send(e, { gif: { ...gif, durationSec: e.overlay.config.durationSec } }) ? 1 : 0;
            return n;
        },
        burst(pid, { names = [], count = null, overlayId = null } = {}) {
            const pool = recent.get(pid) || [];
            const want = new Set((names || []).map(String));
            const picked = want.size ? pool.filter((x) => want.has(x.name)) : pool.slice(-8);
            let n = 0;
            for (const e of open(pid, 'emoterain')) {
                if (overlayId && e.overlay.id !== Number(overlayId)) continue;
                n += send(e, { burst: { list: (picked.length ? picked : pool.slice(-8)).map((x) => x.src), count: count || e.overlay.config.burstCount } }) ? 1 : 0;
            }
            return n;
        },
        pushWords(pid) {
            if (!words) return 0;
            let n = 0;
            for (const e of open(pid, 'topwords')) n += send(e, { words: words.view(pid, e.overlay.config.count) }) ? 1 : 0;
            return n;
        },
        /** A frame for one overlay of the profile (the widget API's calls): pages reached, 0 when it is not open. */
        sendTo(pid, overlayId, type, data) {
            const e = svc?.entry(overlayId);
            if (!e || e.overlay.profileId !== Number(pid) || e.overlay.type !== type || !e.clients.size) return 0;
            return send(e, data);
        },
        /** The goal bar's tier marks for an open goal page (service onGoal hook). */
        tiersFor: (config, current) => tierView(config?.tiers, current),
        recentEmotes: (pid) => (recent.get(pid) || []).slice(),
        pickShoutoutClip,
        _state: { recent, refreshed, steamSeen },
    };
}

export default { createMediaOverlays, MEDIA_TYPES, SAMPLES };
