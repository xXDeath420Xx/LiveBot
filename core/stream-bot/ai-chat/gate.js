/*
 * Wave E: the output gate. Every line the AI writes passes here before it reaches chat; a line that fails is never sent (the
 * streamer's fallback line is sent instead, and that line passes the same gate when it is saved and again when it is sent).
 *
 *   tidy(raw, { maxChars, name })  → text   one line, no markup, no "Name:" prefix, no thinking tags, no @mentions, no leading
 *                                           command characters (/ . \ !), cut at a word or sentence end
 *   checkOutput(text, { filters, neverSay, allowSwearing, maxChars }) → { ok, text, reason, rule }
 *     refused, whatever any setting says:
 *       slur         core/hate-terms.js findHateTerm (the bot-wide floor; leet, look-alikes, spacing)
 *       link         any web address: scheme, www, name.tld (also "dot com", "[.]", "hxxp", look-alike dots, spaced dots and
 *                    slashes, zero-width characters; the forms come from core/obfuscated-url.js canonicalStages)
 *       command      a line that still starts with / . \ or ! after tidying (Twitch and Kick read those as commands)
 *       mention      @everyone / @here
 *     refused by the streamer's settings:
 *       swearing     the text-to-speech word list (community/speech.js maskProfanity), unless "Allow swearing" is on
 *       never_say    the AI's own "never say" words (look-alike spellings too)
 *       filter       the channel's own chat filters (features_enabled.automod of every Twitch and Kick channel of the profile),
 *                    run with look-alike folding on: banned words, caps, symbols, repeats, zalgo, number spam, fancy letters,
 *                    pretend moderator lines, longest message. Links are refused above whatever the filter says.
 * Pure. Tested in tests/wave-e-gate.test.js.
 */
import { findHateTerm } from '../../hate-terms.js';
import { canonicalStages } from '../../obfuscated-url.js';
import { maskProfanity } from '../community/speech.js';
import { evaluateMessage } from '../../../services/certifried-bot/kick-automod.js';

const TLDS = 'com|net|org|io|gg|tv|xyz|live|co|me|link|store|shop|ly|be|app|dev|ru|cn|uk|de|fr|info|biz|site|online|club|top|click|fun|lol|wtf|cc|to|sh|so|ai|us|ca|au|nl|pl|in|it|es|tk|ml|ga|cf|gq|pw|ws|vip|win|bid|stream|chat|social|pro|one|today|world|zone|gift|money|codes|run|page|cloud|host|space|website|tech|news|media';
// A plain dot counts only with no space around it ("game. It" is prose); bracketed dots may have spaces.
const DOMAIN_RE = new RegExp(`(^|[^\\p{L}\\p{N}@])[\\p{L}\\p{N}][\\p{L}\\p{N}-]{0,62}(?:\\.|\\s?(?:\\(dot\\)|\\[dot\\]|\\[\\.\\]|\\(\\.\\)|\\{\\.\\})\\s?)(${TLDS})(?![\\p{L}\\p{N}])`, 'iu');
// After obfuscated-url.js removes the spaces around dots and slashes ("discord . gg / abc"), prose glues too ("game.it was"),
// so that form only counts with a path or a top-level name prose never ends in.
const STRONG_TLDS = 'com|net|org|gg|tv|io|xyz|ly|ru|cn|link|shop|store|site|online|click|top|app|dev';
const SPACED_LINK_RE = new RegExp(`[\\p{L}\\p{N}-]{2,}\\.(?:${STRONG_TLDS})(?![\\p{L}\\p{N}])|[\\p{L}\\p{N}-]{2,}\\.[a-z]{2,24}\\/[\\p{L}\\p{N}]`, 'iu');
const GLUED_STAGES = new Set(['spacing', 'url_syntax']);
const SPOKEN_DOT_RE = new RegExp(`\\b[a-z0-9-]{2,}\\s+(dot|d0t|punto)\\s+(${TLDS})\\b`, 'i');
const SCHEME_RE = /\b(h\W{0,2}[tx]\W{0,2}[tx]\W{0,2}ps?|ftp|file|data|javascript)\s*[:;]\s*\/?\/?|\bwww\s*[.。．]/i;
// Character classes built from code points (the source stays ASCII; U+2028 in a regex literal would end the line).
function hexChar(n) { return '\\u' + n.toString(16).padStart(4, '0'); }
const range = (a, b) => (a === b ? hexChar(a) : hexChar(a) + '-' + hexChar(b));
const INVISIBLE_RE = new RegExp('[' + [[0x00, 0x1f], [0x7f, 0x7f], [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x2064], [0xfeff, 0xfeff]].map(([a, b]) => range(a, b)).join('') + ']', 'g');
const QUOTES_RE = new RegExp(`^["'${hexChar(0x201c)}${hexChar(0x2018)}]+|["'${hexChar(0x201d)}${hexChar(0x2019)}]+$`, 'g');
const ODD_DOTS = new RegExp('[' + [0x3002, 0xff61, 0xff0e, 0xfe52, 0x2024, 0x2027].map(hexChar).join('') + ']', 'g');
const PREFIX_RE = /^[\s/.\\!]+/;
const MENTION_ALL_RE = /@\s*(everyone|here|channel|chat)\b/i;

/** One clean chat line from a model's answer. */
export function tidy(raw, { maxChars = 200, name = '' } = {}) {
    let s = String(raw ?? '');
    s = s.replace(/<think>[\s\S]*?<\/think>/gi, ' ').replace(/<\/?[a-z][^>]{0,40}>/gi, ' ');
    s = s.replace(/```[\s\S]*?```/g, ' ').replace(/[`*#>~]+/g, '');
    s = s.replace(INVISIBLE_RE, ' ').replace(/\s+/g, ' ').trim();
    if (name) {
        const esc = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        s = s.replace(new RegExp(`^(?:${esc}|assistant|bot|answer)\\s*[:\\-–]\\s*`, 'i'), '');
    }
    s = s.replace(QUOTES_RE, '').trim();
    // @mentions the model wrote are dropped (the bot addresses the asker itself); the word after @ goes too.
    s = s.replace(/(^|\s)@[\p{L}\p{N}_]{1,40}/gu, '$1').replace(/\s+/g, ' ').trim();
    s = s.replace(PREFIX_RE, '').trim();
    if (s.length > maxChars) {
        const cut = s.slice(0, maxChars);
        const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
        s = end >= Math.floor(maxChars * 0.4) ? cut.slice(0, end + 1) : cut.replace(/\s+\S*$/, '').replace(/[,;:\-–]+$/, '') + '…';
    }
    return s.trim();
}

/** Does the text contain a web address in any spelling? */
export function hasLink(text) {
    const s = String(text ?? '');
    if (!s) return false;
    if (SCHEME_RE.test(s) || SPOKEN_DOT_RE.test(s) || /[\p{Cf}]/u.test(s)) return true;
    const forms = [s, s.replace(ODD_DOTS, '.')];
    const glued = [];
    try { for (const st of canonicalStages(s)) (GLUED_STAGES.has(st.name) ? glued : forms).push(st.text); } catch { /* the plain forms still count */ }
    return forms.some((f) => DOMAIN_RE.test(f) || SCHEME_RE.test(f)) || glued.some((f) => SPACED_LINK_RE.test(f) || SCHEME_RE.test(f));
}

/**
 * @param {string} text   a line already through tidy()
 * @param {object} o
 * @param {Array<{settings:object, channel:string}>} [o.filters]   the channel filters (features_enabled.automod) of the profile's channels
 * @param {string[]} [o.neverSay]
 * @param {boolean} [o.allowSwearing]
 * @param {number} [o.maxChars]
 */
export function checkOutput(text, { filters = [], neverSay = [], allowSwearing = false, maxChars = 400 } = {}) {
    const s = String(text ?? '').trim();
    const no = (reason, rule) => ({ ok: false, text: s, reason, rule });
    if (!s) return no('the answer was empty', 'empty');
    if (s.length > maxChars + 1) return no('the answer was too long', 'length');
    if (PREFIX_RE.test(s)) return no('the answer started like a chat command', 'command');
    if (MENTION_ALL_RE.test(s)) return no('the answer tried to ping everyone', 'mention');
    if (findHateTerm(s)) return no('the answer contained a slur', 'slur');
    if (hasLink(s)) return no('the answer contained a link', 'link');
    if (!allowSwearing && maskProfanity(s) !== s) return no('the answer contained swearing', 'swearing');
    if (neverSay.length && evaluateMessage(s, { words: neverSay, lookalikes: true })) return no('the answer used a word you listed under "Never say"', 'never_say');
    for (const f of filters || []) {
        if (!f?.settings || typeof f.settings !== 'object') continue;
        const hit = evaluateMessage(s, { ...f.settings, links: true, clips_allow: false, lookalikes: true }, { channel: f.channel || '' });
        if (hit) return no(`your chat filters would remove it (${hit.reason})`, `filter:${hit.rule}`);
    }
    return { ok: true, text: s, reason: null, rule: null };
}

export default { tidy, hasLink, checkOutput };
