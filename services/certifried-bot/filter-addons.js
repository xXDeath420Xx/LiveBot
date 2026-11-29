/**
 * Chat filter add-ons (Wave B, 2026-11-23; gap list #8 and the pass-2 filter row). Pure helpers the shared filter engine
 * (kick-automod.js evaluateMessage, used by the Twitch and Kick chat bots) calls. No DB, no network.
 *
 *   foldLookalikes(text)          lower-case text with look-alike letters turned into plain ones: Cyrillic / Greek letters that
 *                                 look Latin, fullwidth and "fancy" maths letters, circled and squared letters, small capitals,
 *                                 leet digits (0→o, 1→i, 3→e, 4→a, 5→s, 7→t, @→a, $→s), accents and invisible characters
 *                                 stripped. Runs before the banned-words check when `lookalikes` is on, so "fr3e c0in" and
 *                                 "ｆｒｅｅ" meet a "free" entry.
 *   zalgoScore(text)              the largest run of stacked combining marks on one letter
 *   stylisedShare(text)           how many letters (0..1) come from the fancy-letter blocks
 *   countEmotes({ text, twitchEmotes, platform })   Twitch: the IRC emote positions; Kick: [emote:id:name] tokens
 *   numberShare(text)             { digits, share } digits among the non-space characters
 *   isFakeRemoval(text)           text pretending a moderator removed something ("<message deleted>", "was timed out" …)
 *   clipLinks(text)               [{ url, platform, channel|null, slug }] every Twitch or Kick clip link in the message
 *   onlyAllowedClips(text, { allowed, owners })   true when every link in the message is a clip of an allowed channel
 *                                 (owners: slug → channel login, from the Helix lookup the live path does first)
 *
 * The rules themselves (and their limits) are in kick-automod.js. Tested in tests/wave-b-filters.test.js.
 */

// Letters that look like Latin ones: the confusables spammers actually use (Unicode TR39 prototypes for a-z).
const CONFUSABLE = Object.freeze({
    'а': 'a', 'в': 'b', 'с': 'c', 'ԁ': 'd', 'е': 'e', 'ё': 'e', 'һ': 'h', 'і': 'i', 'ї': 'i', 'ј': 'j', 'к': 'k', 'ӏ': 'l', 'м': 'm',
    'н': 'h', 'о': 'o', 'р': 'p', 'ԛ': 'q', 'г': 'r', 'ѕ': 's', 'т': 't', 'ц': 'u', 'ѵ': 'v', 'ԝ': 'w', 'х': 'x', 'у': 'y',
    'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'γ': 'y',
    'ω': 'w', 'μ': 'u',
    'ᴀ': 'a', 'ʙ': 'b', 'ᴄ': 'c', 'ᴅ': 'd', 'ᴇ': 'e', 'ꜰ': 'f', 'ɢ': 'g', 'ʜ': 'h', 'ɪ': 'i', 'ᴊ': 'j', 'ᴋ': 'k', 'ʟ': 'l', 'ᴍ': 'm',
    'ɴ': 'n', 'ᴏ': 'o', 'ᴘ': 'p', 'ʀ': 'r', 'ꜱ': 's', 'ᴛ': 't', 'ᴜ': 'u', 'ᴠ': 'v', 'ᴡ': 'w', 'ʏ': 'y', 'ᴢ': 'z',
    'ı': 'i', 'ł': 'l', 'ø': 'o', 'đ': 'd', 'ħ': 'h', 'ŧ': 't', 'ß': 'ss', 'æ': 'ae', 'œ': 'oe', 'ƒ': 'f',
});
const LEET = Object.freeze({ '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '@': 'a', '$': 's', '|': 'l' });

/** One code point from the circled / squared / fullwidth / regional-indicator blocks as a plain letter, or null. */
function foldFancy(cp) {
    if (cp >= 0xFF01 && cp <= 0xFF5E) return String.fromCharCode(cp - 0xFEE0).toLowerCase();
    if (cp >= 0x24B6 && cp <= 0x24CF) return String.fromCharCode(97 + cp - 0x24B6);
    if (cp >= 0x24D0 && cp <= 0x24E9) return String.fromCharCode(97 + cp - 0x24D0);
    if (cp >= 0x1F130 && cp <= 0x1F149) return String.fromCharCode(97 + cp - 0x1F130);
    if (cp >= 0x1F150 && cp <= 0x1F169) return String.fromCharCode(97 + cp - 0x1F150);
    if (cp >= 0x1F170 && cp <= 0x1F189) return String.fromCharCode(97 + cp - 0x1F170);
    if (cp >= 0x1F1E6 && cp <= 0x1F1FF) return String.fromCharCode(97 + cp - 0x1F1E6);
    return null;
}
const SMALL_CAPS = new Set([0x0299, 0x029C, 0x026A, 0x029F, 0x0274, 0x0280, 0x028F, 0xA730, 0xA731]);
const isFancyCp = (cp) => (cp >= 0x1D400 && cp <= 0x1D7FF) || (cp >= 0xFF21 && cp <= 0xFF5A) || (cp >= 0x24B6 && cp <= 0x24E9)
    || (cp >= 0x1F130 && cp <= 0x1F189) || (cp >= 0x1F1E6 && cp <= 0x1F1FF) || (cp >= 0x1D00 && cp <= 0x1D2B) || SMALL_CAPS.has(cp);

export function foldLookalikes(text) {
    let out = '';
    for (const ch of String(text || '')) {
        const fancy = foldFancy(ch.codePointAt(0));
        if (fancy != null) { out += fancy; continue; }
        // NFKD: maths alphanumerics become plain letters, accents a base letter plus a mark (dropped here).
        const c = ch.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
        for (const x of c) out += CONFUSABLE[x] ?? LEET[x] ?? x;
    }
    return out.replace(/[​-‏⁠-⁤﻿­͏᠎]/g, '');
}

/** The largest number of combining marks stacked on one base character. */
export function zalgoScore(text) {
    let best = 0;
    let run = 0;
    for (const ch of String(text || '')) {
        if (/\p{M}/u.test(ch)) { run++; if (run > best) best = run; } else run = 0;
    }
    return best;
}

/** Share (0..1) of letters that come from the fancy-letter blocks; 0 for fewer than 4 letters. */
export function stylisedShare(text) {
    let letters = 0;
    let fancy = 0;
    for (const ch of String(text || '')) {
        const cp = ch.codePointAt(0);
        const f = isFancyCp(cp);
        if (!f && !/\p{L}/u.test(ch)) continue;
        letters++;
        if (f) fancy++;
    }
    return letters < 4 ? 0 : fancy / letters;
}

const KICK_EMOTE = /\[emote:\d{1,12}:[^\]\s]{1,60}\]/g;
/** How many emotes the message holds. twitchEmotes: the IRC tag ({ id: ['0-4', '6-10'] }). */
export function countEmotes({ text = '', twitchEmotes = null, platform = 'twitch' } = {}) {
    if (platform === 'kick') return (String(text).match(KICK_EMOTE) || []).length;
    if (!twitchEmotes || typeof twitchEmotes !== 'object') return 0;
    let n = 0;
    for (const list of Object.values(twitchEmotes)) n += Array.isArray(list) ? list.length : 0;
    return n;
}

export function numberShare(text) {
    const s = String(text || '').replace(/\s/g, '');
    const digits = (s.match(/\p{Nd}/gu) || []).length;
    return { digits, share: s.length ? digits / s.length : 0 };
}

const FAKE_REMOVAL = [
    /<\s*message\s+deleted\s*>/i,
    /\bmessage\s+(was\s+)?(deleted|removed)\s+by\s+(a\s+)?(moderator|mod|admin)/i,
    /\b(has\s+been|have\s+been|was)\s+(timed\s*out|permanently\s+banned|banned)\b/i,
    /\btimed\s+out\s+for\s+\d+\s*(s|sec|secs|seconds|m|min|mins|minutes)\b/i,
    /\bthis message has been removed\b/i,
];
export function isFakeRemoval(text) {
    const raw = String(text || '');
    const folded = foldLookalikes(raw);
    return FAKE_REMOVAL.some((re) => re.test(raw) || re.test(folded));
}

const CLIP_PATTERNS = [
    { platform: 'twitch', re: /(?:https?:\/\/)?clips\.twitch\.tv\/(?:embed\?clip=)?([A-Za-z0-9_-]{3,100})/gi, hasChannel: false },
    { platform: 'twitch', re: /(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\/([A-Za-z0-9_]{2,25})\/clip\/([A-Za-z0-9_-]{3,100})/gi, hasChannel: true },
    { platform: 'kick', re: /(?:https?:\/\/)?(?:www\.)?kick\.com\/([A-Za-z0-9_-]{2,40})\/clips\/(clip_[A-Za-z0-9]{6,60})/gi, hasChannel: true },
    { platform: 'kick', re: /(?:https?:\/\/)?(?:www\.)?kick\.com\/([A-Za-z0-9_-]{2,40})\?clip=(clip_[A-Za-z0-9]{6,60})/gi, hasChannel: true },
];
export function clipLinks(text) {
    const out = [];
    const s = String(text || '');
    for (const { platform, re, hasChannel } of CLIP_PATTERNS) {
        for (const m of s.matchAll(re)) {
            out.push({ url: m[0], platform, channel: hasChannel ? m[1].toLowerCase() : null, slug: hasChannel ? m[2] : m[1], start: m.index, end: m.index + m[0].length });
        }
    }
    return out;
}

// Anything else that looks like a link (kept in step with kick-automod.js URL_RE).
const ANY_LINK = /(https?:\/\/\S+|www\.\S+|\b[a-z0-9-]+\.(com|net|org|io|gg|tv|xyz|live|co|me|link|store|shop)\b\S*)/i;

/**
 * True when the message has at least one link and every link is a clip of an allowed channel. allowed: lower-case channel
 * logins (the channel's own plus approved ones). owners: { slug: login } for clips.twitch.tv links, whose channel is not in the URL.
 */
export function onlyAllowedClips(text, { allowed = [], owners = {} } = {}) {
    const ok = new Set((allowed || []).map((x) => String(x).toLowerCase()).filter(Boolean));
    if (!ok.size) return false;
    const s = String(text || '');
    const clips = clipLinks(s);
    if (!clips.length) return false;
    for (const c of clips) {
        const who = c.channel || (owners && owners[c.slug] ? String(owners[c.slug]).toLowerCase() : null);
        if (!who || !ok.has(who)) return false;
    }
    let rest = s;
    for (const c of [...clips].sort((a, b) => b.start - a.start)) rest = `${rest.slice(0, c.start)} ${rest.slice(c.end)}`;
    return !ANY_LINK.test(rest);
}

/** clips.twitch.tv slugs whose channel needs a Helix lookup (at most 5 a message). */
export const slugsToResolve = (text) => clipLinks(text).filter((c) => c.platform === 'twitch' && !c.channel).map((c) => c.slug).slice(0, 5);

export default { foldLookalikes, zalgoScore, stylisedShare, countEmotes, numberShare, isFakeRemoval, clipLinks, onlyAllowedClips, slugsToResolve };
