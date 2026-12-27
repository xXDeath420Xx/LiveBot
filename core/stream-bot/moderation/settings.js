/*
 * Stream bot Wave B moderation (2026-11-23, wave-b-report.md): the settings, kept in the profile's settings under `moderation`.
 * Pure; every dashboard save goes through cleanModeration(), which checks each value and fills the defaults.
 *
 *   lockdown   raid / bot protection (gap #5): when to switch on by itself, what to switch on, when to switch back off;
 *              `offline` (2026-12-27): open chat when the stream goes live, lock it when the stream ends, with its own protections
 *   sweep      "remove everyone who just said X" (gap #6): look-back, action, who is left alone, keep sweeping, blocked term
 *   automod    the AutoMod held-message queue (gap #7): autoDeny = deny a held message our own chat filters would remove
 *   gate       the participation gate (gap #48): account age and watch time before commands work (and optionally chat)
 *   trusted    trusted viewers (gap #49): non-moderators who may run chosen CertiFried mod commands
 *   bans       per-viewer feature bans (gap #49): no TTS, song requests, games … for one viewer
 *   ping       the mod-to-streamer alert (gap #50)
 *   history    the searchable chat history (gap #19): off until switched on; rows are kept CHAT_LOG_DAYS
 *
 * Names in CertiFried's own words: Lockdown (not emergency mode), Sweep (not nuke), Trusted viewers (not operators).
 */

export const CHAT_LOG_DAYS = 14;
export const TRUSTED_COMMANDS = Object.freeze({
    permit: 'Let a viewer post a link (!permit)',
    title: 'Change the title (!title)',
    game: 'Change the category (!game)',
    timeout: 'Time a viewer out (!timeout name [seconds])',
    lockdown: 'Start or end a lockdown (!lockdown, !lockdown off)',
    sweep: 'Sweep a phrase from chat (!sweep phrase)',
    ping: 'Alert the streamer (!ping message)',
});
export const FEATURES = Object.freeze({
    tts: { label: 'Text to speech', steps: ['tts.say'] },
    songs: { label: 'Song requests', steps: ['music.command'] },
    games: { label: 'Chat games', steps: ['games.command', 'extras.command'] },
    media: { label: 'Media share', steps: ['media.command'] },
    store: { label: 'Points store', steps: ['store.command'] },
    points: { label: 'Points commands (give, gamble …)', steps: ['viewers.command', 'currency.command'] },
    ai: { label: 'AI replies (@mention, !ask)', steps: ['ai.ask'] },   // Wave E: core/stream-bot/ai-chat checks it for chat questions
});
export const PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube']);
export const AUTOMOD_LEVELS = Object.freeze([0, 1, 2, 3, 4]);   // 0: leave AutoMod as it is
export const CHAT_DELAYS = Object.freeze([2, 4, 6]);           // Twitch non_moderator_chat_delay_duration accepts only these
export const AUTO_WHEN = Object.freeze(['always', 'live', 'offline']);
export const LIMITS = Object.freeze({
    trigCount: [2, 500], trigSeconds: [5, 300], ratePerMinute: [20, 5000], followersMinutes: [0, 129600], slowSeconds: [3, 120],
    quietMinutes: [1, 120], maxMinutes: [5, 720], notice: 300, raidViewers: [1, 100_000], offlineDelay: [0, 120],
    lookback: [5, 600], sweepSeconds: [1, 1_209_600], keep: [0, 600], blockMinutes: [5, 10080], watchMinutes: [0, 100_000],
    accountDays: [0, 3650], trusted: 50, bans: 300, pingCooldown: [0, 600],
});

const bool = (v, d = false) => (v === undefined || v === null || v === '' ? d : v === true || v === 'true' || v === 1 || v === '1' || v === 'on');
const int = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
const text = (v, max, d = '') => String(v ?? d).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const LOGIN = /^[a-z0-9_.-]{1,40}$/;

export const DEFAULT_NOTICE = 'Chat is in lockdown for a few minutes while we deal with a wave of spam. Thanks for your patience.';
export const DEFAULT_OFFLINE_NOTICE = 'The stream is over, so chat is locked down until the next one. See you then!';
export const DEFAULT_LIVE_NOTICE = 'We are live! Chat is open again.';

function trigger(r, d) {
    const o = obj(r);
    return { on: bool(o.on, d.on), count: int(o.count, LIMITS.trigCount, d.count), seconds: int(o.seconds, LIMITS.trigSeconds, d.seconds) };
}

/** What a lockdown switches on. The wave lockdown and the offline lockdown each keep their own set (`do`, `offline.do`). */
function cleanDo(r, d) {
    const o = obj(r);
    return {
        followers: bool(o.followers, d.followers), followersMinutes: int(o.followersMinutes, LIMITS.followersMinutes, 10),
        slow: bool(o.slow, d.slow), slowSeconds: int(o.slowSeconds, LIMITS.slowSeconds, 10),
        subOnly: bool(o.subOnly, false),        // Twitch subscriber_mode
        uniqueChat: bool(o.uniqueChat, false),  // Twitch unique_chat_mode: no repeated messages
        chatDelay: bool(o.chatDelay, false),    // Twitch non_moderator_chat_delay: moderators see lines before chat does
        chatDelaySeconds: CHAT_DELAYS.includes(Number(o.chatDelaySeconds)) ? Number(o.chatDelaySeconds) : 2,
        shield: bool(o.shield, false), emoteOnly: bool(o.emoteOnly, false),
        automodLevel: AUTOMOD_LEVELS.includes(Number(o.automodLevel)) ? Number(o.automodLevel) : 0,
        notice: bool(o.notice, d.notice), noticeText: text(o.noticeText, LIMITS.notice, d.noticeText) || d.noticeText,
        holdNew: bool(o.holdNew, true),   // Kick and YouTube: remove first-time chatters' lines while it lasts
    };
}

export function cleanLockdown(r = {}) {
    const o = obj(r);
    const t = obj(o.triggers);
    const off = obj(o.offline);
    return {
        auto: bool(o.auto, false),
        autoWhen: AUTO_WHEN.includes(o.autoWhen) ? o.autoWhen : 'always',   // when "Start by itself" may fire
        triggers: {
            firstChatters: trigger(t.firstChatters, { on: true, count: 8, seconds: 30 }),
            actions: trigger(t.actions, { on: true, count: 5, seconds: 30 }),
            follows: trigger(t.follows, { on: true, count: 20, seconds: 30 }),
            suspicious: trigger(t.suspicious, { on: false, count: 3, seconds: 60 }),
            rate: { on: bool(obj(t.rate).on, false), perMinute: int(obj(t.rate).perMinute, LIMITS.ratePerMinute, 300) },
            // An incoming raid of at least this many viewers. Off by default: most raids are friends, not attacks.
            raid: { on: bool(obj(t.raid).on, false), minViewers: int(obj(t.raid).minViewers, LIMITS.raidViewers, 100) },
        },
        do: cleanDo(o.do, { followers: true, slow: true, notice: true, noticeText: DEFAULT_NOTICE }),
        autoEnd: bool(o.autoEnd, true),   // off: a wave lockdown stays on until a person ends it
        quietMinutes: int(o.quietMinutes, LIMITS.quietMinutes, 5),
        maxMinutes: int(o.maxMinutes, LIMITS.maxMinutes, 60),
        announceEnd: bool(o.announceEnd, true),
        // Live and offline: lock chat while the stream is offline and open it when it goes live.
        offline: {
            liftOnLive: bool(off.liftOnLive, false),       // the stream went live: any lockdown ends
            lockOnEnd: bool(off.lockOnEnd, false),         // the stream ended: the offline lockdown starts and stays until the next stream
            delayMinutes: int(off.delayMinutes, LIMITS.offlineDelay, 5),   // wait this long first, so a dropped stream that comes back is not locked
            liveNotice: bool(off.liveNotice, true),
            liveNoticeText: text(off.liveNoticeText, LIMITS.notice, DEFAULT_LIVE_NOTICE) || DEFAULT_LIVE_NOTICE,
            do: cleanDo(off.do, { followers: true, slow: false, notice: true, noticeText: DEFAULT_OFFLINE_NOTICE }),
        },
    };
}

export function cleanSweep(r = {}) {
    const o = obj(r);
    const ex = obj(o.exclude);
    return {
        lookbackSeconds: int(o.lookbackSeconds, LIMITS.lookback, 60),
        action: ['delete', 'timeout'].includes(o.action) ? o.action : 'delete',
        seconds: int(o.seconds, LIMITS.sweepSeconds, 60),
        keepSeconds: int(o.keepSeconds, LIMITS.keep, 0),
        exclude: { vip: bool(ex.vip, true), sub: bool(ex.sub, true), trusted: bool(ex.trusted, true), watchMinutes: int(ex.watchMinutes, LIMITS.watchMinutes, 0) },
        blockTerm: bool(o.blockTerm, false),
        blockMinutes: int(o.blockMinutes, LIMITS.blockMinutes, 60),
    };
}

export function cleanGate(r = {}) {
    const o = obj(r);
    const ex = obj(o.exempt);
    const plats = Array.isArray(o.platforms) ? o.platforms.filter((p) => PLATFORMS.includes(p)) : [...PLATFORMS];
    return {
        on: bool(o.on, false),
        minAccountDays: int(o.minAccountDays, LIMITS.accountDays, 0),
        minWatchMinutes: int(o.minWatchMinutes, LIMITS.watchMinutes, 0),
        deleteMessages: bool(o.deleteMessages, false),
        exempt: { sub: bool(ex.sub, true), vip: bool(ex.vip, true), trusted: bool(ex.trusted, true) },
        platforms: [...new Set(plats)],
    };
}

function cleanPerson(p) {
    const o = obj(p);
    const platform = PLATFORMS.includes(o.platform) ? o.platform : null;
    const login = text(o.login, 40).replace(/^@/, '').toLowerCase();
    if (!platform || !LOGIN.test(login)) return null;
    const id = /^[A-Za-z0-9_-]{1,64}$/.test(String(o.id ?? '')) ? String(o.id) : null;
    return { platform, login, id, name: text(o.name, 60) || login };
}

export function cleanTrusted(list) {
    const errors = [];
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
        const p = cleanPerson(raw);
        if (!p) { errors.push('Trusted viewers: each needs a platform and a user name.'); continue; }
        if (out.some((x) => x.platform === p.platform && x.login === p.login)) continue;
        const commands = (Array.isArray(raw.commands) ? raw.commands : []).filter((c) => Object.hasOwn(TRUSTED_COMMANDS, c));
        out.push({ ...p, commands: [...new Set(commands)], liveOnly: bool(raw.liveOnly, true) });
    }
    if (out.length > LIMITS.trusted) errors.push(`Trusted viewers: at most ${LIMITS.trusted}.`);
    return { value: out.slice(0, LIMITS.trusted), errors: [...new Set(errors)] };
}

export function cleanBans(list) {
    const errors = [];
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
        const p = cleanPerson(raw);
        if (!p) { errors.push('Feature bans: each needs a platform and a user name.'); continue; }
        const features = (Array.isArray(raw.features) ? raw.features : []).filter((f) => Object.hasOwn(FEATURES, f));
        if (!features.length) continue;
        const prev = out.find((x) => x.platform === p.platform && x.login === p.login);
        if (prev) { prev.features = [...new Set([...prev.features, ...features])]; continue; }
        out.push({ ...p, features: [...new Set(features)], note: text(raw.note, 120) });
    }
    if (out.length > LIMITS.bans) errors.push(`Feature bans: at most ${LIMITS.bans} viewers.`);
    return { value: out.slice(0, LIMITS.bans), errors: [...new Set(errors)] };
}

export function cleanModeration(input = {}, previous = {}) {
    const r = obj(input);
    const p = obj(previous);
    const pick = (k) => (r[k] === undefined ? p[k] : r[k]);
    const trusted = cleanTrusted(pick('trusted'));
    const bans = cleanBans(pick('bans'));
    const ping = obj(pick('ping'));
    const value = {
        lockdown: cleanLockdown(pick('lockdown')),
        sweep: cleanSweep(pick('sweep')),
        automod: { autoDeny: bool(obj(pick('automod')).autoDeny, false) },
        gate: cleanGate(pick('gate')),
        trusted: trusted.value,
        bans: bans.value,
        ping: { mods: bool(ping.mods, true), cooldownSeconds: int(ping.cooldownSeconds, LIMITS.pingCooldown, 30), push: bool(ping.push, true) },
        history: { on: bool(obj(pick('history')).on, false) },
    };
    const errors = [...trusted.errors, ...bans.errors];
    return { ok: !errors.length, errors, value };
}

export const defaults = () => cleanModeration({}, {}).value;
export const settingsOf = (profile) => cleanModeration(profile?.settings?.moderation || {}, {}).value;

/** Which feature a step type belongs to (FEATURES), or null. */
export function featureOfStep(type) {
    for (const [k, f] of Object.entries(FEATURES)) if (f.steps.includes(type)) return k;
    return null;
}

export default { CHAT_LOG_DAYS, TRUSTED_COMMANDS, FEATURES, LIMITS, DEFAULT_NOTICE, DEFAULT_OFFLINE_NOTICE, DEFAULT_LIVE_NOTICE, CHAT_DELAYS, AUTO_WHEN, cleanModeration, cleanLockdown, cleanSweep, cleanGate, cleanTrusted, cleanBans, defaults, settingsOf, featureOfStep };
