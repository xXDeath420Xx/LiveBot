/*
 * Wave D profile settings (`media` in the stream bot profile's settings JSON), cleaned (pure). The overlays' looks are in each
 * overlay's own settings (overlays/types-wave-d.js); these are the chat-side rules, edited on /studio/web/clips and /studio/web/media.
 *
 *   shoutout   !so plays a clip of the channel on the Clip player (Twitch): which clip, how far back, longest clip
 *   autoClip   #51: a clip when chat floods with chosen emotes (N lines from at least P viewers within T s; 3-minute minimum
 *              cooldown), a chat line with the link, a replay on the Clip player. Off by default.
 *   pasted     who may paste a clip of this channel in chat to replay it on the Clip player: off, mods (and VIPs), everyone
 *   gif        #29 !gif <words>: off by default; who may use it, cooldowns, platforms, words never searched
 *   topWords   #55 the word vote's chat command and rules (display only, nothing is earned)
 *   gameInfo   #37 !gameinfo: the category's Steam store line (name, short description, link)
 *
 *   mediaOf(profile) → complete settings          cleanMedia(input, current) → { ok, errors[], value }
 * Tested in tests/wave-d-settings.test.js.
 */
import { CLIP_PICKS } from './clips.js';

export const MEDIA_LIMITS = Object.freeze({
    days: [0, 3650], maxSec: [5, 60], emotes: 20, emote: 40, count: [3, 200], windowSec: [3, 60], people: [1, 50], cooldownMin: [3, 120], message: 200,
    userCooldownSec: [0, 3600], cooldownSec: [0, 600], blocked: 500, command: 20, minLength: [1, 10], ignore: 500, autoEndSec: [0, 3600],
});
export const WHO = Object.freeze(['everyone', 'subs', 'vips', 'mods']);
export const WHO_LABEL = Object.freeze({ everyone: 'Everyone', subs: 'Subscribers, VIPs and mods', vips: 'VIPs and mods', mods: 'Mods only' });
export const PASTED = Object.freeze(['off', 'mods', 'everyone']);
export const PASTED_LABEL = Object.freeze({ off: 'Nobody', mods: 'Mods and VIPs', everyone: 'Everyone' });
const COMMAND = /^[a-z0-9_]{1,20}$/;

export const MEDIA_DEFAULTS = Object.freeze({
    shoutout: { enabled: true, pick: 'top', days: 365, maxSec: 30, featuredFirst: true },
    autoClip: { enabled: false, emotes: [], count: 12, windowSec: 10, people: 4, cooldownMin: 3, announce: true, message: 'Clipped it: {clip.url}', replay: true },
    pasted: 'mods',
    gif: { enabled: false, command: 'gif', who: 'everyone', userCooldownSec: 60, cooldownSec: 10, platforms: ['twitch', 'kick'], blocked: [] },
    topWords: { command: 'words', mode: 'words', onePerViewer: true, minLength: 2, ignore: [], autoEndSec: 0 },
    gameInfo: { enabled: false, command: 'gameinfo' },
});

const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const bool = (v, d) => (v === undefined || v === null ? d : v === true || v === 'true' || v === 'on' || v === 1 || v === '1');
const int = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
const pick = (v, list, d) => (list.includes(v) ? v : d);
const text = (v, max, d = '') => (v == null ? d : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max));
const words = (v, max, each, d = []) => {
    if (v == null) return d;
    const list = Array.isArray(v) ? v : String(v).split(/[\s,]+/);
    return [...new Set(list.map((x) => String(x).trim()).filter((x) => x && x.length <= each && !/[\u0000-\u001f]/.test(x)))].slice(0, max);
};
const cmd = (v, d, label, errors) => {
    const c = String(v ?? d).trim().replace(/^!/, '').toLowerCase();
    if (!COMMAND.test(c)) { errors?.push(`${label}: the command may use 1 to 20 letters, numbers or _.`); return d; }
    return c;
};

function clean(input, cur, errors) {
    const r = obj(input);
    const c = obj(cur);
    const D = MEDIA_DEFAULTS;
    const so = { ...obj(c.shoutout), ...obj(r.shoutout) };
    const ac = { ...obj(c.autoClip), ...obj(r.autoClip) };
    const gf = { ...obj(c.gif), ...obj(r.gif) };
    const tw = { ...obj(c.topWords), ...obj(r.topWords) };
    const gi = { ...obj(c.gameInfo), ...obj(r.gameInfo) };
    const L = MEDIA_LIMITS;
    const emotes = words(ac.emotes, L.emotes, L.emote, D.autoClip.emotes);
    const autoOn = bool(ac.enabled, D.autoClip.enabled);
    if (autoOn && !emotes.length) errors?.push('Automatic clips: list at least one emote to watch for.');
    const platforms = Array.isArray(gf.platforms) ? ['twitch', 'kick', 'youtube'].filter((p) => gf.platforms.includes(p)) : D.gif.platforms;
    if (Array.isArray(gf.platforms) && bool(gf.enabled, false) && !platforms.length) errors?.push('!gif: tick at least one platform.');
    return {
        shoutout: { enabled: bool(so.enabled, D.shoutout.enabled), pick: pick(so.pick, CLIP_PICKS, D.shoutout.pick), days: int(so.days, L.days, D.shoutout.days),
            maxSec: int(so.maxSec, L.maxSec, D.shoutout.maxSec), featuredFirst: bool(so.featuredFirst, D.shoutout.featuredFirst) },
        autoClip: { enabled: autoOn && emotes.length > 0, emotes, count: int(ac.count, L.count, D.autoClip.count), windowSec: int(ac.windowSec, L.windowSec, D.autoClip.windowSec),
            people: int(ac.people, L.people, D.autoClip.people), cooldownMin: int(ac.cooldownMin, L.cooldownMin, D.autoClip.cooldownMin), announce: bool(ac.announce, D.autoClip.announce),
            message: text(ac.message, L.message, D.autoClip.message).trim() || D.autoClip.message, replay: bool(ac.replay, D.autoClip.replay) },
        pasted: pick(r.pasted ?? c.pasted, PASTED, D.pasted),
        gif: { enabled: bool(gf.enabled, D.gif.enabled), command: cmd(gf.command, D.gif.command, '!gif', errors), who: pick(gf.who, WHO, D.gif.who),
            userCooldownSec: int(gf.userCooldownSec, L.userCooldownSec, D.gif.userCooldownSec), cooldownSec: int(gf.cooldownSec, L.cooldownSec, D.gif.cooldownSec),
            platforms: platforms.length ? platforms : D.gif.platforms, blocked: words(gf.blocked, 60, 40, D.gif.blocked).map((w) => w.toLowerCase()) },
        topWords: { command: cmd(tw.command, D.topWords.command, 'Word vote', errors), mode: pick(tw.mode, ['words', 'numbers'], D.topWords.mode),
            onePerViewer: bool(tw.onePerViewer, D.topWords.onePerViewer), minLength: int(tw.minLength, L.minLength, D.topWords.minLength),
            ignore: words(tw.ignore, 100, 25, D.topWords.ignore).map((w) => w.toLowerCase()), autoEndSec: int(tw.autoEndSec, L.autoEndSec, D.topWords.autoEndSec) },
        gameInfo: { enabled: bool(gi.enabled, D.gameInfo.enabled), command: cmd(gi.command, D.gameInfo.command, '!gameinfo', errors) },
    };
}

export const mediaOf = (profile) => clean({}, profile?.settings?.media || {}, null);
export function cleanMedia(input, current = {}) {
    const errors = [];
    const value = clean(input, current, errors);
    if (value.gif.command === value.topWords.command || value.gif.command === value.gameInfo.command || value.topWords.command === value.gameInfo.command) {
        errors.push('Each command needs its own name.');
    }
    return { ok: !errors.length, errors: [...new Set(errors)], value };
}

/** May this viewer use a command limited to `who`? roles from the chat event (broadcaster, moderator, vip, subscriber …). */
export function allowedFor(who, roles = []) {
    const r = new Set(Array.isArray(roles) ? roles : []);
    const mod = r.has('broadcaster') || r.has('moderator');
    if (who === 'mods') return mod;
    if (who === 'vips') return mod || r.has('vip');
    if (who === 'subs') return mod || r.has('vip') || r.has('subscriber') || r.has('member');
    return true;
}

export default { MEDIA_DEFAULTS, MEDIA_LIMITS, WHO, PASTED, mediaOf, cleanMedia, allowedFor };
