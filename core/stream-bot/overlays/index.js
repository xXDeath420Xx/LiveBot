/*
 * Stream bot overlays and alerts (Phase 3; docs/superpowers/specs/2026-11-19-stream-bot-design.md §9; migration 459).
 * Module map:
 *
 *   config.js    overlay types, alert kinds, settings and their validation, goal counting (pure)
 *   store.js     stream_bot_overlays and stream_bot_overlay_media
 *   media.js     the image and video library (files outside git)
 *   service.js   the live side: SSE pages, alerts, chat, event list, goals, counters, now playing, overlay actions, widgets
 *   widgets.js   the widgets' rules: tip jar, sub and hype train, polls, credits, labels, Test frames (pure)
 *   emotes.js    7TV, BTTV and FFZ emote lists for the profile's Twitch channel (read here, served through images.js)
 *   chat.js      Twitch / Kick / YouTube chat notifications → chat lines and removals (pure)
 *   images.js    chat emotes and badges served from this server
 *   goal-numbers.js   goals that show a real number: all followers or subs, or the streamer's goal on Twitch
 *   actions.js   Show text on stream, Show an image or video on stream, Change a goal
 *   http.js      the overlay key and the SSE helper
 *   privacy.js   /privacy export and delete
 *
 *   attachOverlays(box, { onRequest }) → { service, ostore, media, images, goals }
 *     Called once from core/stream-bot/index.js build(). It only wraps what is already there, so nothing else changes
 *     when overlays fail to load:
 *       hub.dispatch / hub.hasDevice   target 'overlay' goes to the overlay service (the engine's client-action path:
 *                                      templates rendered, dry run, "Needs an overlay", queueing, the dispatch row)
 *       feed.publish                   every published event also reaches the overlays (alerts, lists, goals, counters)
 *       ingest.twitch / ingest.kick    chat with badges and emotes, and deletions and bans, before normalisation
 *       ingest.youtubeRaw              YouTube chat lines, Super Chats, deletions and bans (youtube/service.js hands every
 *                                      liveChatMessage over before normalising it; nothing arrives until YouTube is set up)
 *       hub.use({ onRequest })         CertiFried Studio's 'overlays.list'; every other method goes where it went before
 *       music onQueueChanged           song request queue changes reach Now playing overlays showing "Up next"
 *     and registers the overlay actions with actions.js registerActionType().
 */
import fs from 'node:fs/promises';
import { createOverlayStore } from './store.js';
import { botSet } from '../viewers/bots.js';
import { createOverlayService } from './service.js';
import { createMediaLibrary } from './media.js';
import { createImageProxy } from './images.js';
import { registerOverlayActions } from './actions.js';
import { createGoalNumbers } from './goal-numbers.js';
import { createWatchStore } from '../watch/frames.js';
import { registerWatchActions } from '../watch/steps.js';
import { twitchChat, kickChat, youtubeChat } from './chat.js';
import { maskProfanity, ownVoiceViewerText } from '../community/speech.js';
import { createThirdPartyEmotes } from './emotes.js';
import { coverage } from '../scopes.js';

/** Read a sentence aloud with CertiFried's Piper voices (utils/piper-tts.js) → WAV bytes. */
export function piperSynthesizer(logger = null) {
    let mod = null;
    return async (text, voice, { profileOwnerId = null } = {}) => {
        mod ||= await import('../../../utils/piper-tts.js');
        // Alert messages are other people's text: a voice trained from a real person reads them only in its owner's own
        // profile, after they opted in (core/stream-bot/community/speech.js ownVoiceViewerText); otherwise Ryan reads them.
        const owner = voice ? mod.getVoiceInfo?.(voice)?.ownerId : null;
        const v = voice && (!owner || await ownVoiceViewerText(voice, owner, profileOwnerId)) ? voice : 'ryan';
        const file = await mod.synthesize(maskProfanity(String(text).slice(0, 200)), v, { where: { place: 'alert', profileOwnerId } });   // swear words and slurs read as "bleep" (W2.7)
        if (!file) return null;
        try { return await fs.readFile(file); } finally { fs.unlink(file).catch(() => logger?.debug?.('[StreamBotOverlay] tts temp file left')); }
    };
}

/**
 * The Twitch features (scopes.js TWITCH_FEATURES keys) the profile's Twitch channel has granted, across the Stream bot grant
 * and the server grants (the same sources as the Connections page, live.js connectionHealth), or null with no Twitch channel.
 */
export async function twitchFeatures({ store, pool, profileId }) {
    const ch = (await store.listChannels(profileId)).find((c) => c.platform === 'twitch');
    if (!ch) return null;
    const grants = {};
    const grant = await store.getTwitchGrant(profileId).catch(() => null);
    if (grant && String(grant.twitch_user_id) === String(ch.platform_user_id) && grant.status === 'active') grants.streamBot = grant.scopes || [];
    try {
        const [rows] = await pool.query('SELECT token_scopes, tier_b_scopes FROM twitch_role_sync_config WHERE broadcaster_twitch_id = ? AND enabled = 1', [String(ch.platform_user_id)]);
        grants.serverAnalytics = rows.flatMap((r) => String(r.token_scopes || '').split(/[\s,]+/).filter(Boolean));
        grants.serverWrite = rows.flatMap((r) => String(r.tier_b_scopes || '').split(/[\s,]+/).filter(Boolean));
    } catch { /* table missing: the Stream bot grant alone */ }
    return new Set(coverage(grants).filter((f) => f.covered).map((f) => f.key));
}

/** Viewers on each linked platform now (stream-info.js, cached 60 s per channel): { live, platforms: { twitch: { live, viewers } … } }. No total:
 *  what may be added up is decided where it is drawn (youtube/policy.js). */
export async function viewerCounts({ store, streamInfo, profileId }) {
    const out = { live: false, platforms: {} };
    if (!streamInfo) return out;
    for (const c of await store.listChannels(profileId)) {
        if (!['twitch', 'kick', 'youtube'].includes(c.platform) || out.platforms[c.platform]) continue;
        const info = await streamInfo.get({ profileId, platform: c.platform, channelId: String(c.platform_user_id) }).catch(() => null);
        const live = !!info?.live;
        out.platforms[c.platform] = { live, viewers: live ? Math.max(0, Number(info.viewers) || 0) : 0 };
        out.live ||= live;
    }
    return out;
}

export async function attachOverlays(box, { onRequest = null } = {}) {
    const { store, hub, feed, ingest, logger, pool } = box;
    const encryption = (await import('../../../utils/encryption.js')).default;
    const actionsMod = await import('../actions.js');
    const ostore = createOverlayStore({ db: pool, prefix: store.prefix || 'stream_bot_', encryption, botsOf: async (pid) => (await box.viewers?.service?.botsFor(pid)) ?? botSet() });
    const media = createMediaLibrary({ ostore });
    const images = createImageProxy({ logger });
    const emotes = createThirdPartyEmotes({ logger });
    const service = createOverlayService({
        store, ostore, media, sounds: box.sounds, render: box.render, images, logger, emotes,
        nowPlaying: (profileId) => box.music?.service?.player?.nowPlaying(profileId) || null,
        // 2026-12-02: Now playing's "Show up next" (requests waiting, then autoplay; core/stream-bot/music/upnext.js)
        upNext: async (profileId, n, opts) => (typeof box.music?.service?.upNext === 'function' ? box.music.service.upNext(profileId, n, opts) : []),
        autoplayKey: (profileId, n) => (typeof box.music?.service?.autoplayKey === 'function' ? box.music.service.autoplayKey(profileId, n) : ''),
        synthesize: piperSynthesizer(logger),
        baseUrl: process.env.DASHBOARD_URL || 'https://certifriedmultitool.com',
        twitchFeatures: (profileId) => twitchFeatures({ store, pool, profileId }),
        viewerCounts: (profileId) => viewerCounts({ store, streamInfo: box.streamInfo, profileId }),
        chatPolls: () => box.control?.polls || null,   // core/stream-bot/control (attached after the overlays)
        heartView: (profileId) => box.heart?.service?.view(profileId) || null,   // core/stream-bot/heart (Studio 0.2.14)
    });
    const goals = createGoalNumbers({ service, totals: box.totals, helix: box.helix, logger });
    service.use(goals.plugin);
    const serviceRef = { current: service };
    registerOverlayActions(actionsMod, { serviceRef });
    // 2026-12-13: the Game watcher's "save the last seconds as examples" step (core/stream-bot/watch).
    registerWatchActions(actionsMod, { store: createWatchStore() });
    // A request added, approved, removed or cleared: Now playing overlays showing "Up next" read the list again.
    box.music?.service?.onQueueChanged?.((profileId) => service.onQueueChanged(profileId)
        .catch((err) => logger?.warn?.(`[StreamBotOverlay] up next failed: ${err?.message}`)));

    const dispatch = hub.dispatch.bind(hub);
    hub.dispatch = (d) => (d?.target === 'overlay' ? service.dispatch(d) : dispatch(d));
    const hasDevice = hub.hasDevice.bind(hub);
    hub.hasDevice = (profileId, target, capability = null) => hasDevice(profileId, target, capability) || (target === 'overlay' && service.isConnected(profileId, capability));

    const publish = feed.publish.bind(feed);
    feed.publish = (profileId, ev) => {
        publish(profileId, ev);
        service.onEvent(profileId, ev).catch((err) => logger?.warn?.(`[StreamBotOverlay] event failed: ${err?.message}`));
    };

    const tw = ingest.twitch;
    ingest.twitch = (subType, event, specKey) => {
        try { const r = twitchChat(subType, event); if (r) service.onChat('twitch', r).catch(() => {}); } catch { /* chat overlay is best effort */ }
        return tw(subType, event, specKey);
    };
    const kk = ingest.kick;
    ingest.kick = (eventType, event) => {
        try { const r = kickChat(eventType, event); if (r) service.onChat('kick', r).catch(() => {}); } catch { /* chat overlay is best effort */ }
        return kk(eventType, event);
    };
    const yt = ingest.youtubeRaw;
    ingest.youtubeRaw = (item, channelId) => {
        try { const r = youtubeChat(item, channelId); if (r) service.onChat('youtube', r).catch(() => {}); } catch { /* chat overlay is best effort */ }
        return typeof yt === 'function' ? yt(item, channelId) : undefined;
    };

    if (onRequest) {
        hub.use({ onRequest: (conn, method, params) => (String(method).startsWith('overlays.') ? service.onStudioRequest(conn, method, params) : onRequest(conn, method, params)) });
    }
    return { service, ostore, media, images, goals, emotes };   // emotes: Wave D's emote rain reads the same 7TV / BTTV / FFZ lists
}

export default { attachOverlays, piperSynthesizer };
