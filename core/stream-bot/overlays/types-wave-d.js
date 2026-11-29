/*
 * Stream bot overlays, Wave D (2026-11-23, competitor-gap-analysis.md wave D, wave-d-report.md): the settings of eight more overlay
 * types and the goal bar's tiers (pure). config.js lists the types and calls these from defaultConfig() and withDefaults(); the
 * helpers it passes in (h) are config.js's own clampInt / pick / bool / color / text / cleanBox / textStyle / listOf, so the rules
 * match every other type. This file imports nothing from config.js (no import cycle). Drawn by public/js/stream-bot-overlay-media.js;
 * the live side is core/stream-bot/media (its overlay service plugin).
 *
 *   (Twitch's players need at least 400 × 300 px, so both players are 400 px wide at the least.)
 *   clips       Clip player: plays a channel's clip for a shoutout (!so), replays CertiFried's automatic clips and clips of this
 *               channel pasted in chat, and can rotate your own clips (top, newest, featured or shuffled). Twitch's own clip player
 *               (clips.twitch.tv/embed); nothing is downloaded or scraped.
 *   vods        Away screen player: your highlights, past broadcasts or uploads back to back (player.twitch.tv).
 *   emoterain   Emote rain: chat's emotes fall, and burst when chat spams one emote (N in T seconds), on chosen events, or from a step.
 *   gif         GIFs from chat: what !gif finds (GIPHY, rated G) shown for a few seconds.
 *   weather     Weather and time: the weather now at a place you pick (Open-Meteo, free, no key) and the local time there.
 *   steam       Steam achievements: progress and recent unlocks in the game you play (or one you choose); a public Steam profile.
 *   topwords    Top words: a live ranking of the words or numbers chat types while a word vote is open.
 *   socials     Social links: your handles with each platform's icon, in a row or one at a time. No Meta platforms.
 *   goal tiers  cleanGoalTiers(): up to 10 marks on a goal bar, each with a label and an automation that runs when the goal reaches it.
 *
 * Tested in tests/wave-d-overlays.test.js.
 */

/** Platforms the Social links overlay offers. Never Facebook, Instagram, Threads, WhatsApp or Messenger (owner rule: no Meta). */
export const SOCIAL_PLATFORMS = Object.freeze({
    x: { label: 'X', prefix: '@', color: '#e7e9ea' },
    bluesky: { label: 'Bluesky', prefix: '@', color: '#1185fe' },
    youtube: { label: 'YouTube', prefix: '', color: '#ff0033' },
    twitch: { label: 'Twitch', prefix: '', color: '#9146ff' },
    kick: { label: 'Kick', prefix: '', color: '#53fc18' },
    discord: { label: 'Discord', prefix: '', color: '#5865f2' },
    steam: { label: 'Steam', prefix: '', color: '#c7d5e0' },
    reddit: { label: 'Reddit', prefix: '', color: '#ff4500' },
    soundcloud: { label: 'SoundCloud', prefix: '', color: '#ff5500' },
    spotify: { label: 'Spotify', prefix: '', color: '#1ed760' },
    github: { label: 'GitHub', prefix: '', color: '#f0f6fc' },
    kofi: { label: 'Ko-fi', prefix: '', color: '#ff5e5b' },
    patreon: { label: 'Patreon', prefix: '', color: '#ff424d' },
    mastodon: { label: 'Mastodon', prefix: '', color: '#6364ff' },
    website: { label: 'Website', prefix: '', color: '#ffffff' },
});
export const SOCIAL_KEYS = Object.freeze(Object.keys(SOCIAL_PLATFORMS));
/** Names a save may carry that are refused with a reason (Meta). */
export const BLOCKED_SOCIALS = Object.freeze(['facebook', 'instagram', 'threads', 'whatsapp', 'messenger', 'meta', 'oculus']);

export const CLIP_SOURCES = Object.freeze(['top', 'recent', 'featured', 'random']);
export const CLIP_SOURCE_LABEL = Object.freeze({ top: 'Most watched first', recent: 'Newest first', featured: 'Featured clips only', random: 'Shuffled' });
export const VOD_SOURCES = Object.freeze(['highlight', 'archive', 'upload', 'all']);
export const VOD_SOURCE_LABEL = Object.freeze({ highlight: 'Highlights', archive: 'Past broadcasts', upload: 'Uploads', all: 'All of them' });
export const VOD_ORDERS = Object.freeze(['newest', 'views', 'random']);
export const VOD_ORDER_LABEL = Object.freeze({ newest: 'Newest first', views: 'Most watched first', random: 'Shuffled' });
export const RAIN_MODES = Object.freeze(['rain', 'rise', 'burst']);
export const RAIN_MODE_LABEL = Object.freeze({ rain: 'Fall from the top', rise: 'Rise from the bottom', burst: 'Only explosions (no steady rain)' });
/** Events that can set off an emote explosion (YouTube activity included: nothing is earned, it only shows). */
export const BURST_EVENTS = Object.freeze(['follow', 'sub', 'resub', 'gift_sub', 'cheer', 'raid', 'tip', 'kicks.gifted', 'membership']);
export const BURST_EVENT_LABEL = Object.freeze({ follow: 'Follows', sub: 'New subs', resub: 'Resubs', gift_sub: 'Gift subs', cheer: 'Bits', raid: 'Raids', tip: 'Tips', 'kicks.gifted': 'Kicks', membership: 'YouTube members' });
export const WEATHER_UNITS = Object.freeze(['metric', 'imperial']);
export const WORD_MODES = Object.freeze(['words', 'numbers']);
export const SOCIAL_MODES = Object.freeze(['row', 'column', 'rotate']);
export const SOCIAL_MODE_LABEL = Object.freeze({ row: 'All in a row', column: 'All in a column', rotate: 'One at a time' });

export const WAVE_D_LIMITS = Object.freeze({
    clipWidth: [400, 1920], clipMaxSec: [5, 60], clipGapSec: [0, 600], clipDays: [0, 3650], clipCount: [5, 100], line: 80,
    vodWidth: [400, 1920], vodCount: [1, 50], vodMinutes: [1, 240],
    rainSize: [24, 256], rainMax: [5, 200], rainFall: [2, 30], rainPer: [1, 20], comboCount: [0, 50], comboSec: [2, 60], burstCount: [5, 120],
    gifHeight: [120, 720], gifSec: [3, 30],
    weatherPlace: 80,
    steamRecent: [0, 10], steamPopupSec: [3, 30], steamWidth: [240, 1200],
    wordsCount: [3, 10], wordsWidth: [200, 1200],
    socials: 12, handle: 80, iconSize: [16, 96], rotateSec: [2, 60], socialGap: [0, 120],
    tiers: 10, tierLabel: 40,
});

const C = { position: 'center', margin: 48 };
export const WAVE_D_DEFAULTS = Object.freeze({
    clips: () => ({ ...C, width: 960, font: 'system', fontSize: 24, textColor: '#ffffff', accentColor: '#b4e04f', plate: 'soft',
        showTitle: true, showName: true, shoutouts: true, replays: true, rotation: false, rotationSource: 'top', rotationDays: 90, rotationCount: 20,
        maxSec: 30, gapSec: 5, muted: false, shoutoutLine: 'Go and follow {name}' }),
    vods: () => ({ ...C, margin: 0, width: 1920, font: 'system', fontSize: 24, textColor: '#ffffff', plate: 'soft',
        source: 'highlight', count: 10, order: 'newest', maxMinutes: 15, muted: false, showTitle: true }),
    emoterain: () => ({ mode: 'rain', fromChat: true, size: 72, max: 60, fallSec: 6, perMessage: 3, comboCount: 5, comboSec: 8, burstCount: 30,
        burstOn: ['raid'], platforms: ['twitch', 'kick', 'youtube'], thirdParty: true }),
    gif: () => ({ ...C, height: 320, durationSec: 8, showName: true, showWords: false, font: 'system', fontSize: 22, textColor: '#ffffff', plate: 'soft' }),
    weather: () => ({ ...C, position: 'top-right', font: 'system', fontSize: 30, textColor: '#ffffff', accentColor: '#b4e04f', plate: 'soft',
        place: '', lat: '', lon: '', timeZone: '', units: 'metric', showTime: true, hour12: false, showFeels: false, showWind: true, showHumidity: false, label: '' }),
    steam: () => ({ ...C, position: 'bottom-left', width: 520, font: 'system', fontSize: 20, textColor: '#ffffff', accentColor: '#b4e04f', barColor: '#66c0f4', plate: 'soft',
        steamId: '', appId: '', recent: 3, showProgress: true, popup: true, popupSec: 8 }),
    topwords: () => ({ ...C, position: 'top-right', width: 440, font: 'system', fontSize: 22, textColor: '#ffffff', accentColor: '#b4e04f', barColor: '#9146ff', plate: 'soft',
        title: 'Top words', count: 5, showCounts: true, hideWhenIdle: true }),
    socials: () => ({ ...C, position: 'bottom', margin: 32, font: 'system', fontSize: 26, textColor: '#ffffff', shadowColor: '#000000', iconColor: 'brand',
        iconSize: 36, mode: 'row', rotateSec: 6, gap: 28, plate: 'none', items: [] }),
});

const num = (v) => { const n = Number(v); return v === '' || v == null || !Number.isFinite(n) ? null : n; };
const STEAM64 = /^7656\d{13}$/;
const VANITY = /^[A-Za-z0-9_-]{2,32}$/;

/** The Social links items: [{ platform, handle }] (empty handles dropped; Meta refused with a reason). */
export function cleanSocialItems(raw, h, errors = null) {
    const out = [];
    for (const it of h.listOf(raw)) {
        if (!it || typeof it !== 'object') continue;
        const platform = String(it.platform ?? '').trim().toLowerCase();
        const handle = h.text(it.handle, WAVE_D_LIMITS.handle).replace(/\s+/g, ' ').trim();
        if (!platform && !handle) continue;
        if (BLOCKED_SOCIALS.includes(platform)) { errors?.push('Social links: Facebook, Instagram, Threads and WhatsApp are not offered (CertiFried supports no Meta platforms).'); continue; }
        if (!SOCIAL_KEYS.includes(platform)) { errors?.push(`Social links: "${platform.slice(0, 20)}" is not one of the platforms offered.`); continue; }
        if (!handle) continue;
        if (out.length >= WAVE_D_LIMITS.socials) { errors?.push(`Social links: at most ${WAVE_D_LIMITS.socials}.`); break; }
        out.push({ platform, handle });
    }
    return out;
}

/** A goal's tiers: [{ at, label, automationId }] sorted by `at`, each above 0 and at most the target. ids.automationIds checks ownership. */
export function cleanGoalTiers(raw, target, h, ids = {}, errors = null) {
    const out = [];
    for (const t of h.listOf(raw)) {
        if (!t || typeof t !== 'object') continue;
        const at = num(t.at);
        const label = h.text(t.label, WAVE_D_LIMITS.tierLabel).trim();
        const aid = /^\d{1,15}$/.test(String(t.automationId ?? '')) ? Number(t.automationId) : '';
        if (at == null && !label && !aid) continue;
        if (at == null || at <= 0) { errors?.push('Goal tiers: each tier needs an amount above 0.'); continue; }
        if (at > target) { errors?.push(`Goal tiers: ${at} is above the goal's target (${target}).`); continue; }
        if (aid && ids.automationIds && !ids.automationIds.has(aid)) { errors?.push('Goal tiers: a tier runs an automation that no longer exists.'); continue; }
        if (out.some((x) => x.at === at)) { errors?.push(`Goal tiers: two tiers are at ${at}.`); continue; }
        if (out.length >= WAVE_D_LIMITS.tiers) { errors?.push(`Goal tiers: at most ${WAVE_D_LIMITS.tiers}.`); break; }
        out.push({ at: Math.round(at * 100) / 100, label, automationId: aid });
    }
    return out.sort((a, b) => a.at - b.at);
}

/** Settings of one Wave D overlay type (h: config.js helpers). */
export function cleanWaveD(type, r, d, h, ids = {}, errors = null) {
    const L = WAVE_D_LIMITS;
    switch (type) {
        case 'clips':
            return { ...h.cleanBox(r, d), ...h.textStyle(r, d), accentColor: h.color(r.accentColor, d.accentColor), width: h.clampInt(r.width, L.clipWidth, d.width),
                showTitle: h.bool(r.showTitle, d.showTitle), showName: h.bool(r.showName, d.showName), shoutouts: h.bool(r.shoutouts, d.shoutouts), replays: h.bool(r.replays, d.replays),
                rotation: h.bool(r.rotation, d.rotation), rotationSource: h.pick(r.rotationSource, CLIP_SOURCES, d.rotationSource),
                rotationDays: h.clampInt(r.rotationDays, L.clipDays, d.rotationDays), rotationCount: h.clampInt(r.rotationCount, L.clipCount, d.rotationCount),
                maxSec: h.clampInt(r.maxSec, L.clipMaxSec, d.maxSec), gapSec: h.clampInt(r.gapSec, L.clipGapSec, d.gapSec), muted: h.bool(r.muted, d.muted),
                shoutoutLine: h.text(r.shoutoutLine, L.line, d.shoutoutLine).trim() };
        case 'vods':
            return { ...h.cleanBox(r, d), ...h.textStyle(r, d), width: h.clampInt(r.width, L.vodWidth, d.width), source: h.pick(r.source, VOD_SOURCES, d.source),
                count: h.clampInt(r.count, L.vodCount, d.count), order: h.pick(r.order, VOD_ORDERS, d.order), maxMinutes: h.clampInt(r.maxMinutes, L.vodMinutes, d.maxMinutes),
                muted: h.bool(r.muted, d.muted), showTitle: h.bool(r.showTitle, d.showTitle) };
        case 'emoterain': {
            const platforms = Array.isArray(r.platforms) ? ['twitch', 'kick', 'youtube'].filter((p) => r.platforms.includes(p)) : d.platforms;
            if (Array.isArray(r.platforms) && !platforms.length) errors?.push('Emote rain: show at least one platform.');
            const burstOn = Array.isArray(r.burstOn) ? BURST_EVENTS.filter((e) => r.burstOn.includes(e)) : d.burstOn;
            return { mode: h.pick(r.mode, RAIN_MODES, d.mode), fromChat: h.bool(r.fromChat, d.fromChat), size: h.clampInt(r.size, L.rainSize, d.size), max: h.clampInt(r.max, L.rainMax, d.max),
                fallSec: h.clampInt(r.fallSec, L.rainFall, d.fallSec), perMessage: h.clampInt(r.perMessage, L.rainPer, d.perMessage),
                comboCount: h.clampInt(r.comboCount, L.comboCount, d.comboCount), comboSec: h.clampInt(r.comboSec, L.comboSec, d.comboSec),
                burstCount: h.clampInt(r.burstCount, L.burstCount, d.burstCount), burstOn, platforms: platforms.length ? platforms : d.platforms, thirdParty: h.bool(r.thirdParty, d.thirdParty) };
        }
        case 'gif':
            return { ...h.cleanBox(r, d), ...h.textStyle(r, d), height: h.clampInt(r.height, L.gifHeight, d.height), durationSec: h.clampInt(r.durationSec, L.gifSec, d.durationSec),
                showName: h.bool(r.showName, d.showName), showWords: h.bool(r.showWords, d.showWords) };
        case 'weather': {
            const place = h.text(r.place, L.weatherPlace, d.place).trim();
            const lat = num(r.lat);
            const lon = num(r.lon);
            const okPos = lat != null && lon != null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
            if (place && !okPos) errors?.push('Weather: use "Find" to pick the place from the list, so CertiFried knows where it is.');
            let tz = h.text(r.timeZone, 64).trim();
            if (tz) { try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); } catch { errors?.push(`Weather: "${tz.slice(0, 40)}" is not a time zone.`); tz = ''; } }
            return { ...h.cleanBox(r, d), ...h.textStyle(r, d), accentColor: h.color(r.accentColor, d.accentColor), place: okPos ? place : '',
                lat: okPos ? Math.round(lat * 10000) / 10000 : '', lon: okPos ? Math.round(lon * 10000) / 10000 : '', timeZone: okPos ? tz : '',
                units: h.pick(r.units, WEATHER_UNITS, d.units), showTime: h.bool(r.showTime, d.showTime), hour12: h.bool(r.hour12, d.hour12), showFeels: h.bool(r.showFeels, d.showFeels),
                showWind: h.bool(r.showWind, d.showWind), showHumidity: h.bool(r.showHumidity, d.showHumidity), label: h.text(r.label, 40, d.label).trim() };
        }
        case 'steam': {
            let steamId = h.text(r.steamId, 120).trim().replace(/^https?:\/\/steamcommunity\.com\/(?:id|profiles)\//i, '').replace(/\/+$/, '');
            if (steamId && !STEAM64.test(steamId) && !VANITY.test(steamId)) { errors?.push('Steam: enter your Steam ID (17 digits) or the name in your profile address (steamcommunity.com/id/<name>).'); steamId = ''; }
            const appId = /^\d{1,10}$/.test(String(r.appId ?? '').trim()) ? String(r.appId).trim() : '';
            if (String(r.appId ?? '').trim() && !appId) errors?.push('Steam: the game is its number in the store address (store.steampowered.com/app/<number>), or empty for the game you are playing.');
            return { ...h.cleanBox(r, d), ...h.textStyle(r, d), width: h.clampInt(r.width, L.steamWidth, d.width), accentColor: h.color(r.accentColor, d.accentColor), barColor: h.color(r.barColor, d.barColor),
                steamId, appId, recent: h.clampInt(r.recent, L.steamRecent, d.recent), showProgress: h.bool(r.showProgress, d.showProgress), popup: h.bool(r.popup, d.popup),
                popupSec: h.clampInt(r.popupSec, L.steamPopupSec, d.popupSec) };
        }
        case 'topwords':
            return { ...h.cleanBox(r, d), ...h.textStyle(r, d), width: h.clampInt(r.width, L.wordsWidth, d.width), accentColor: h.color(r.accentColor, d.accentColor), barColor: h.color(r.barColor, d.barColor),
                title: h.text(r.title, 60, d.title).trim(), count: h.clampInt(r.count, L.wordsCount, d.count), showCounts: h.bool(r.showCounts, d.showCounts), hideWhenIdle: h.bool(r.hideWhenIdle, d.hideWhenIdle) };
        case 'socials': {
            const items = cleanSocialItems(r.items ?? d.items, h, errors);
            return { ...h.cleanBox(r, d), ...h.textStyle(r, d), shadowColor: h.color(r.shadowColor, d.shadowColor), iconColor: h.pick(r.iconColor, ['brand', 'text'], d.iconColor),
                iconSize: h.clampInt(r.iconSize, L.iconSize, d.iconSize), mode: h.pick(r.mode, SOCIAL_MODES, d.mode), rotateSec: h.clampInt(r.rotateSec, L.rotateSec, d.rotateSec),
                gap: h.clampInt(r.gap, L.socialGap, d.gap), items };
        }
        default:
            return {};
    }
}

export const WAVE_D_TYPES = Object.freeze(Object.keys(WAVE_D_DEFAULTS));

export default {
    SOCIAL_PLATFORMS, SOCIAL_KEYS, BLOCKED_SOCIALS, CLIP_SOURCES, VOD_SOURCES, VOD_ORDERS, RAIN_MODES, BURST_EVENTS, WEATHER_UNITS, WORD_MODES, SOCIAL_MODES,
    WAVE_D_LIMITS, WAVE_D_DEFAULTS, WAVE_D_TYPES, cleanSocialItems, cleanGoalTiers, cleanWaveD,
};
