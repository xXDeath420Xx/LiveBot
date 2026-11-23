/*
 * Wave A: the streamer's settings for the public channel page, auto ads, the auto shoutout list, first-wave VIPs and social posts
 * in chat. Each is one key of the stream bot profile's settings JSON (store.setSettingsKey; no table), cleaned here. Pure.
 *
 *   cleanPublicPage(input, prev)   'publicPage'    { public, key, about, showSchedule, showTips, showPoints, hidden[] }
 *   cleanAutoAds(input)            'autoAds'       { enabled, everyMin, length, warn, warnText, startAfterMin, pauseForHype, snoozeForHype }
 *   cleanAutoShoutouts(input)      'autoShoutouts' { enabled, onChat, onRaid, native, list: [{ login, platform, message }] }
 *   cleanFirstWave(input)          'firstWaveVip'  { enabled, count, message }
 *   cleanSocialChat(input)         'socialChat'    { enabled, onlyLive, platforms, template, sources: [{ kind, handle }] }
 * Every cleaner returns { ok, errors[], value }. Tested in tests/wave-a-basics.test.js.
 */
import crypto from 'node:crypto';

const JUNK = /[\u0000-\u001f\u007f]/g;
const str = (v, max) => String(v ?? '').replace(JUNK, ' ').trim().slice(0, max);
const bool = (v, d = false) => (v === undefined || v === null ? d : v === true || v === 'true' || v === 'on' || v === 1 || v === '1');
const intIn = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d; };
const KEY = /^[A-Za-z0-9_-]{16}$/;
export const newPageKey = () => crypto.randomBytes(12).toString('base64url');

export const PUBLIC_PAGE_LIMITS = Object.freeze({ about: 400, hidden: 100 });
export function cleanPublicPage(input = {}, prev = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const p = prev && typeof prev === 'object' ? prev : {};
    const pub = bool(r.public);
    const keep = KEY.test(String(p.key || '')) ? p.key : null;
    const key = pub ? (keep && !r.newKey ? keep : newPageKey()) : keep;
    const hidden = [...new Set((Array.isArray(r.hidden) ? r.hidden : String(r.hidden || '').split(/[\s,]+/))
        .map((h) => String(h || '').trim().replace(/^!/, '').toLowerCase()).filter((h) => /^[a-z0-9_-]{1,50}$/.test(h)))].slice(0, PUBLIC_PAGE_LIMITS.hidden);
    return { ok: true, errors: [], value: { public: pub, key, about: str(r.about, PUBLIC_PAGE_LIMITS.about), showSchedule: bool(r.showSchedule, true), showTips: bool(r.showTips, true), showPoints: bool(r.showPoints, true), showModOnly: bool(r.showModOnly, false), hidden } };
}

/** Twitch allows 30 to 180 second ad breaks; at most one every 8 minutes. */
export const AD_LENGTHS = Object.freeze([30, 60, 90, 120, 150, 180]);
export const AUTO_AD_LIMITS = Object.freeze({ everyMin: [15, 240], startAfterMin: [0, 120], warnText: 300 });
export function cleanAutoAds(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    const every = Math.round(Number(r.everyMin));
    if (!Number.isFinite(every) || every < AUTO_AD_LIMITS.everyMin[0] || every > AUTO_AD_LIMITS.everyMin[1]) errors.push(`Run an ad every ${AUTO_AD_LIMITS.everyMin[0]} to ${AUTO_AD_LIMITS.everyMin[1]} minutes.`);
    const length = AD_LENGTHS.includes(Number(r.length)) ? Number(r.length) : null;
    if (!length) errors.push('Choose an ad length of 30, 60, 90, 120, 150 or 180 seconds.');
    return {
        ok: !errors.length, errors,
        value: {
            enabled: bool(r.enabled), everyMin: intIn(r.everyMin, ...AUTO_AD_LIMITS.everyMin, 60), length: length || 90,
            warn: bool(r.warn, true), warnText: str(r.warnText, AUTO_AD_LIMITS.warnText) || 'A short ad break starts in about a minute. Thanks for sticking around.',
            startAfterMin: intIn(r.startAfterMin, ...AUTO_AD_LIMITS.startAfterMin, 15), pauseForHype: bool(r.pauseForHype, true), snoozeForHype: bool(r.snoozeForHype, false),
        },
    };
}

export const SHOUTOUT_LIMITS = Object.freeze({ list: 100, message: 300 });
const TW_LOGIN = /^[a-z0-9_]{1,25}$/;
const KICK_SLUG = /^[a-z0-9_-]{1,30}$/;
export function cleanAutoShoutouts(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    const raw = Array.isArray(r.list) ? r.list : [];
    if (raw.length > SHOUTOUT_LIMITS.list) errors.push(`At most ${SHOUTOUT_LIMITS.list} channels.`);
    const list = [];
    for (const [i, x] of raw.slice(0, SHOUTOUT_LIMITS.list).entries()) {
        if (!x || typeof x !== 'object') continue;
        const platform = x.platform === 'kick' ? 'kick' : 'twitch';
        const login = str(x.login, 30).replace(/^@/, '').toLowerCase();
        if (!login) continue;
        if (!(platform === 'kick' ? KICK_SLUG : TW_LOGIN).test(login)) { errors.push(`Row ${i + 1}: "${login.slice(0, 30)}" is not a ${platform === 'kick' ? 'Kick' : 'Twitch'} name.`); continue; }
        if (list.some((l) => l.login === login && l.platform === platform)) continue;
        list.push({ login, platform, message: str(x.message, SHOUTOUT_LIMITS.message) });
    }
    return { ok: !errors.length, errors, value: { enabled: bool(r.enabled), onChat: bool(r.onChat, true), onRaid: bool(r.onRaid, true), native: bool(r.native, true),
        message: str(r.message, SHOUTOUT_LIMITS.message) || 'Go give {name} a follow: {url}', list } };
}

export const FIRST_WAVE_LIMITS = Object.freeze({ count: [1, 10], message: 300 });
export function cleanFirstWave(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    return { ok: true, errors: [], value: { enabled: bool(r.enabled), count: intIn(r.count, ...FIRST_WAVE_LIMITS.count, 3),
        message: str(r.message, FIRST_WAVE_LIMITS.message) || '{name} is in the first wave today and has VIP until the stream ends.' } };
}

export const SOCIAL_KINDS = Object.freeze({ bluesky: 'Bluesky', x: 'X', youtube: 'YouTube uploads' });
export function cleanSocialChat(input = {}) {
    const r = input && typeof input === 'object' ? input : {};
    const errors = [];
    const sources = [];
    for (const [i, x] of (Array.isArray(r.sources) ? r.sources : []).slice(0, 10).entries()) {
        if (!x || typeof x !== 'object' || !SOCIAL_KINDS[x.kind]) continue;
        const handle = str(x.handle, 100).replace(/^@/, '').toLowerCase();
        if (!handle) continue;
        if (!/^[a-z0-9_.:-]{1,100}$/.test(handle)) { errors.push(`Account ${i + 1}: that handle has characters it cannot have.`); continue; }
        if (!sources.some((s) => s.kind === x.kind && s.handle === handle)) sources.push({ kind: x.kind, handle });
    }
    const platforms = ['twitch', 'kick', 'all'].includes(r.platforms) ? r.platforms : 'all';
    return { ok: !errors.length, errors, value: { enabled: bool(r.enabled), onlyLive: bool(r.onlyLive, true), platforms, template: str(r.template, 300) || 'New post from {name}: {url}', sources } };
}

export default { cleanPublicPage, cleanAutoAds, cleanAutoShoutouts, cleanFirstWave, cleanSocialChat, newPageKey, AD_LENGTHS, SOCIAL_KINDS };
