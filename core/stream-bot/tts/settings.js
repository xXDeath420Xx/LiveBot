/*
 * Text to speech 2 (Wave F; gaps #13, #66, #67, #68, #70): the `ttsPlus` profile settings, cleaned, and the price of a
 * message by where it came from. Pure: no I/O. The older `tts` settings (voice, profanity mask, length, volume, read names;
 * community/settings.js) stay where they are and still apply: the mask and volume are shared.
 *
 *   ttsPlusOf(profile) / cleanTtsPlus(input, current) → { ok, errors, value }
 *   decideSource({ source, platform, amount, months, rewardId, premium, s }) → { ok, reason, premiumOk, cost }
 *       source   chat (loyalty !tts) | youtube (YouTube chat !tts) | bits | tips | resub | kicks | points (channel points)
 *                | extension (the Twitch extension panel) | automation (the streamer's own steps and tries)
 *       premium  the message uses a premium voice or a sound bite (parse.js usesPremium)
 *     ok false: the source is off or the amount is below its minimum. premiumOk false: read it without premium (parse.js
 *     withoutPremium). cost: loyalty points to hold (chat and extension only; never on YouTube, which never costs or earns).
 *   needsReview(review, roles) → boolean   whether a message waits for a moderator
 *
 * Nothing here charges money. Bits, tips, resubs and KICKs are amounts the viewer already gave on Twitch, Kick or a tip
 * service; CertiFried only reads them. Loyalty points are the stream bot's own free tally.
 * Tested in tests/wave-f-tts.test.js.
 */

export const TTS2_LIMITS = Object.freeze({
    cost: [0, 1_000_000_000], bits: [1, 1_000_000], tip: [0, 100_000], months: [1, 240], kicks: [1, 1_000_000],
    capVoices: [1, 10], capSounds: [0, 20], capChars: [20, 500], capSeconds: [5, 120], holdSec: [0, 300], cooldownSec: [0, 3600],
    tag: 24, blockWords: 200, blockWord: 40, rewards: 10, library: 250, command: 20,
});
export const WHO = Object.freeze(['everyone', 'subs', 'vips', 'mods']);
export const WHO_LABEL = Object.freeze({ everyone: 'Everyone', subs: 'Subscribers, VIPs and moderators', vips: 'VIPs and moderators', mods: 'Moderators only' });
export const APPROVAL = Object.freeze(['none', 'viewers', 'all']);
export const APPROVAL_LABEL = Object.freeze({ none: 'No approval: play after the hold', viewers: 'Viewers wait for a moderator (moderators and VIPs skip it)', all: 'Every message waits for a moderator' });
export const SOURCES = Object.freeze(['chat', 'youtube', 'bits', 'tips', 'resub', 'kicks', 'points', 'extension']);

export const TTS2_DEFAULTS = Object.freeze({
    enabled: false,
    sources: Object.freeze({
        chat: Object.freeze({ on: false, command: 'tts', cost: 100, premiumCost: 300, who: 'everyone', cooldownSec: 30 }),
        youtube: Object.freeze({ on: false, who: 'everyone', premium: false, cooldownSec: 60 }),
        bits: Object.freeze({ on: false, min: 100, premiumMin: 500 }),
        tips: Object.freeze({ on: false, min: 1, premiumMin: 5 }),
        resub: Object.freeze({ on: false, minMonths: 1, premiumMonths: 6 }),
        kicks: Object.freeze({ on: false, min: 100, premiumMin: 500 }),
        points: Object.freeze({ on: false, rewards: Object.freeze([]), premiumRewards: Object.freeze([]) }),
        extension: Object.freeze({ on: false, cost: 100, premiumCost: 300 }),
    }),
    caps: Object.freeze({ voices: 3, sounds: 5, chars: 300, seconds: 30 }),
    review: Object.freeze({ holdSec: 0, approval: 'none' }),
    readNames: true,
    viewerVoice: Object.freeze({ on: true, command: 'voice' }),
    modCommand: 'ttsmod',
    blockWords: Object.freeze([]),
    library: Object.freeze({ voices: Object.freeze({}), sounds: Object.freeze({}), defaultVoice: '' }),
});

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const bool = (v, d) => (v === undefined || v === null ? d : v === true || v === 'true' || v === 'on' || v === 1 || v === '1');
const int = (v, [lo, hi], d) => {
    if (v === '' || v === null || v === undefined) return d;
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const money = (v, [lo, hi], d) => {
    if (v === '' || v === null || v === undefined) return d;
    const n = Math.round(Number(v) * 100) / 100;
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};
const pick = (v, list, d) => (list.includes(v) ? v : d);
const command = (v, d) => {
    const s = String(v ?? '').trim().replace(/^!+/, '').toLowerCase();
    return /^[a-z0-9_]{1,20}$/.test(s) ? s : d;
};
export const cleanTag = (v) => {
    const s = String(v ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '').slice(0, TTS2_LIMITS.tag);
    return s || null;
};
const VOICE_ID = /^[a-z0-9_-]{1,50}$/i;
const SOUND_ID = /^[0-9a-f]{16}$/;
const REWARD_ID = /^[A-Za-z0-9_-]{1,64}$/;

function cleanWords(v) {
    const out = [];
    for (const w of (Array.isArray(v) ? v : String(v ?? '').split(/[\n,]+/))) {
        const s = String(w).toLowerCase().trim().replace(/\s+/g, ' ');
        if (s.replace(/\*/g, '') && s.length <= TTS2_LIMITS.blockWord && !out.includes(s)) out.push(s);
        if (out.length >= TTS2_LIMITS.blockWords) break;
    }
    return out;
}
function cleanRewards(v) {
    const out = [];
    for (const r of Array.isArray(v) ? v : []) {
        const x = obj(r);
        const platform = x.platform === 'kick' ? 'kick' : 'twitch';
        const id = String(x.id ?? '');
        if (!REWARD_ID.test(id) || out.some((o) => o.platform === platform && o.id === id)) continue;
        out.push({ platform, id, title: String(x.title ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) });
        if (out.length >= TTS2_LIMITS.rewards) break;
    }
    return out;
}
function cleanLibrary(raw) {
    const r = obj(raw);
    const voices = {};
    const sounds = {};
    const tags = new Set();
    for (const [id, e] of Object.entries(obj(r.voices)).slice(0, TTS2_LIMITS.library)) {
        if (!VOICE_ID.test(id)) continue;
        const x = obj(e);
        let tag = cleanTag(x.tag);
        if (tag && tags.has(tag)) tag = null;   // a duplicate tag falls back to the voice's own (library.js)
        if (tag) tags.add(tag);
        voices[id] = { on: bool(x.on, false), premium: bool(x.premium, false), ...(tag ? { tag } : {}) };
    }
    for (const [id, e] of Object.entries(obj(r.sounds)).slice(0, TTS2_LIMITS.library)) {
        if (!SOUND_ID.test(id)) continue;
        const x = obj(e);
        let tag = cleanTag(x.tag);
        if (tag && tags.has(tag)) tag = null;
        if (tag) tags.add(tag);
        sounds[id] = { on: bool(x.on, false), ...(tag ? { tag } : {}) };
    }
    return { voices, sounds, defaultVoice: VOICE_ID.test(String(r.defaultVoice || '')) ? String(r.defaultVoice) : '' };
}

/** The settings with every default filled in. */
export function ttsPlusWithDefaults(raw) {
    const r = obj(raw);
    const D = TTS2_DEFAULTS;
    const s = obj(r.sources);
    const c = obj(s.chat); const y = obj(s.youtube); const b = obj(s.bits); const t = obj(s.tips); const re = obj(s.resub);
    const k = obj(s.kicks); const p = obj(s.points); const e = obj(s.extension);
    const caps = obj(r.caps); const rev = obj(r.review); const vv = obj(r.viewerVoice);
    const L = TTS2_LIMITS;
    const out = {
        enabled: bool(r.enabled, D.enabled),
        sources: {
            chat: { on: bool(c.on, D.sources.chat.on), command: command(c.command, D.sources.chat.command), cost: int(c.cost, L.cost, D.sources.chat.cost),
                premiumCost: int(c.premiumCost, L.cost, D.sources.chat.premiumCost), who: pick(c.who, WHO, D.sources.chat.who), cooldownSec: int(c.cooldownSec, L.cooldownSec, D.sources.chat.cooldownSec) },
            youtube: { on: bool(y.on, D.sources.youtube.on), who: pick(y.who, WHO, D.sources.youtube.who), premium: bool(y.premium, D.sources.youtube.premium), cooldownSec: int(y.cooldownSec, L.cooldownSec, D.sources.youtube.cooldownSec) },
            bits: { on: bool(b.on, D.sources.bits.on), min: int(b.min, L.bits, D.sources.bits.min), premiumMin: int(b.premiumMin, L.bits, D.sources.bits.premiumMin) },
            tips: { on: bool(t.on, D.sources.tips.on), min: money(t.min, L.tip, D.sources.tips.min), premiumMin: money(t.premiumMin, L.tip, D.sources.tips.premiumMin) },
            resub: { on: bool(re.on, D.sources.resub.on), minMonths: int(re.minMonths, L.months, D.sources.resub.minMonths), premiumMonths: int(re.premiumMonths, L.months, D.sources.resub.premiumMonths) },
            kicks: { on: bool(k.on, D.sources.kicks.on), min: int(k.min, L.kicks, D.sources.kicks.min), premiumMin: int(k.premiumMin, L.kicks, D.sources.kicks.premiumMin) },
            points: { on: bool(p.on, D.sources.points.on), rewards: cleanRewards(p.rewards), premiumRewards: cleanRewards(p.premiumRewards) },
            extension: { on: bool(e.on, D.sources.extension.on), cost: int(e.cost, L.cost, D.sources.extension.cost), premiumCost: int(e.premiumCost, L.cost, D.sources.extension.premiumCost) },
        },
        caps: { voices: int(caps.voices, L.capVoices, D.caps.voices), sounds: int(caps.sounds, L.capSounds, D.caps.sounds), chars: int(caps.chars, L.capChars, D.caps.chars), seconds: int(caps.seconds, L.capSeconds, D.caps.seconds) },
        review: { holdSec: int(rev.holdSec, L.holdSec, D.review.holdSec), approval: pick(rev.approval, APPROVAL, D.review.approval) },
        readNames: bool(r.readNames, D.readNames),
        viewerVoice: { on: bool(vv.on, D.viewerVoice.on), command: command(vv.command, D.viewerVoice.command) },
        modCommand: command(r.modCommand, D.modCommand),
        blockWords: cleanWords(r.blockWords ?? []),
        library: cleanLibrary(r.library),
    };
    // A premium minimum below the standard one would make premium cheaper: raise it to the standard one.
    const S = out.sources;
    if (S.chat.premiumCost < S.chat.cost) S.chat.premiumCost = S.chat.cost;
    if (S.extension.premiumCost < S.extension.cost) S.extension.premiumCost = S.extension.cost;
    if (S.bits.premiumMin < S.bits.min) S.bits.premiumMin = S.bits.min;
    if (S.tips.premiumMin < S.tips.min) S.tips.premiumMin = S.tips.min;
    if (S.resub.premiumMonths < S.resub.minMonths) S.resub.premiumMonths = S.resub.minMonths;
    if (S.kicks.premiumMin < S.kicks.min) S.kicks.premiumMin = S.kicks.min;
    // The same reward in both lists counts as premium.
    S.points.rewards = S.points.rewards.filter((x) => !S.points.premiumRewards.some((y) => y.platform === x.platform && y.id === x.id));
    // Command words must not clash.
    const words = [S.chat.command, out.viewerVoice.command, out.modCommand];
    if (new Set(words).size !== words.length) { out.viewerVoice.command = D.viewerVoice.command; out.modCommand = D.modCommand; S.chat.command = D.sources.chat.command; }
    return out;
}

export const ttsPlusOf = (profile) => ttsPlusWithDefaults(profile?.settings?.ttsPlus);

/** A dashboard save: the same cleaning, plus messages for what had to change. Keys left out keep their current value. */
export function cleanTtsPlus(input, current = {}) {
    const r = obj(input);
    const merged = { ...obj(current), ...r, sources: { ...obj(obj(current).sources), ...obj(r.sources) }, library: r.library !== undefined ? r.library : obj(current).library };
    for (const k of SOURCES) if (obj(r.sources)[k]) merged.sources[k] = { ...obj(obj(obj(current).sources)[k]), ...obj(r.sources)[k] };
    const value = ttsPlusWithDefaults(merged);
    const errors = [];
    const s = obj(r.sources);
    const words = [obj(s.chat).command, obj(r.viewerVoice).command, r.modCommand].filter((x) => x !== undefined).map((x) => command(x, null));
    if (words.some((w) => w === null)) errors.push('Commands are letters, numbers or _ (up to 20).');
    else if (new Set(words).size !== words.length) errors.push('The !tts, !voice and moderators\' commands must be different words.');
    const lib = obj(obj(r.library).voices);
    const tags = Object.values(lib).map((e) => cleanTag(obj(e).tag)).filter(Boolean);
    if (new Set(tags).size !== tags.length) errors.push('Two voices have the same tag. Each tag must be different.');
    return { ok: !errors.length, errors, value };
}

const has = (roles, r) => (Array.isArray(roles) ? roles.includes(r) : false);
export function allowedFor(who, roles = []) {
    if (has(roles, 'broadcaster') || has(roles, 'moderator')) return true;
    if (who === 'everyone') return true;
    if (who === 'mods') return false;
    if (who === 'vips') return has(roles, 'vip');
    return has(roles, 'vip') || has(roles, 'subscriber') || has(roles, 'member');
}

export function needsReview(review, roles = []) {
    if (!review || review.approval === 'none') return false;
    if (review.approval === 'all') return true;
    return !(has(roles, 'broadcaster') || has(roles, 'moderator') || has(roles, 'vip'));
}

/** Where a message may come from and what it costs (see the header). */
export function decideSource({ source, platform = null, amount = 0, months = 0, rewardId = null, premium = false, s }) {
    const S = s.sources;
    const no = (reason) => ({ ok: false, reason, premiumOk: false, cost: 0 });
    const amt = Number(amount) || 0;
    if (!s.enabled && source !== 'automation') return no('off');
    // YouTube never costs or earns points (owner rule; YouTube API policy III.F.3.c): only its own free chat row.
    if (platform === 'youtube' && !['youtube', 'automation'].includes(source)) return no('youtube');
    switch (source) {
        case 'automation': return { ok: true, reason: null, premiumOk: true, cost: 0 };
        case 'youtube':
            if (!S.youtube.on) return no('off');
            return { ok: true, reason: null, premiumOk: S.youtube.premium, cost: 0 };
        case 'chat':
            if (!S.chat.on) return no('off');
            return { ok: true, reason: null, premiumOk: true, cost: premium ? S.chat.premiumCost : S.chat.cost };
        case 'extension':
            if (!S.extension.on || platform !== 'twitch') return no('off');
            return { ok: true, reason: null, premiumOk: true, cost: premium ? S.extension.premiumCost : S.extension.cost };
        case 'bits':
            if (!S.bits.on) return no('off');
            if (amt < S.bits.min) return no('below');
            return { ok: true, reason: null, premiumOk: amt >= S.bits.premiumMin, cost: 0 };
        case 'tips':
            if (!S.tips.on) return no('off');
            if (amt < S.tips.min) return no('below');
            return { ok: true, reason: null, premiumOk: amt >= S.tips.premiumMin, cost: 0 };
        case 'kicks':
            if (!S.kicks.on) return no('off');
            if (amt < S.kicks.min) return no('below');
            return { ok: true, reason: null, premiumOk: amt >= S.kicks.premiumMin, cost: 0 };
        case 'resub': {
            if (!S.resub.on) return no('off');
            const m = Number(months) || 0;
            if (m < S.resub.minMonths) return no('below');
            return { ok: true, reason: null, premiumOk: m >= S.resub.premiumMonths, cost: 0 };
        }
        case 'points': {
            if (!S.points.on) return no('off');
            const plat = platform === 'kick' ? 'kick' : 'twitch';
            const hit = (list) => list.some((r) => r.platform === plat && r.id === String(rewardId || ''));
            if (hit(S.points.premiumRewards)) return { ok: true, reason: null, premiumOk: true, cost: 0 };
            if (hit(S.points.rewards)) return { ok: true, reason: null, premiumOk: false, cost: 0 };
            return no('not_linked');
        }
        default: return no('unknown');
    }
}

export default { TTS2_LIMITS, TTS2_DEFAULTS, WHO, WHO_LABEL, APPROVAL, APPROVAL_LABEL, SOURCES, ttsPlusWithDefaults, ttsPlusOf, cleanTtsPlus, decideSource, needsReview, allowedFor, cleanTag };
