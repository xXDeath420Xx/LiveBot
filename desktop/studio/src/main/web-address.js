'use strict';
/*
 * Voice browser: heard words → one checked https:// address (design §5.3, §5.7). Pure text in, text out; nothing here
 * touches the network, a window or a file, and nothing throws. An address is only ever built as
 * "https://" + a host that passed hostOk + a fixed path, a handle or an encodeURIComponent-ed query.
 *
 * Inputs are the words as the matcher hands them over (already through normaliseNumbers, so "four twenty" is "420");
 * every function normalises them again with voice-match, and none of them requires pc-match (pc-match imports
 * platform() from here, so the other direction would be a circular import).
 *
 *   hostOk(host)                 lower-case labels of letters/digits/hyphens, not starting or ending with "-", at least one
 *                                dot, <= 253 chars, a TLD-shaped last label (2+ letters or xn--, so no IP address, hex or octal form), not localhost
 *   joinWords(words)             normalised words joined with nothing, [a-z0-9-] only ("certified multi tool" → "certifiedmultitool")
 *   spokenAddress(words, { dotless = true } = {})
 *                                step 0: "orsokuma dot com" → https://orsokuma.com (com net org tv gg io ca, and co uk) | null.
 *                                dotless: also the form Whisper writes as "orsokuma.com", which reaches here as "orsokuma
 *                                com" (normalise turns every "." into a space): 2+ words ending in one of those endings, a
 *                                leading http / https / www dropped, the rest joined into one name ("bbc co uk" → bbc.co.uk)
 *   builtIn(words, sites)        step 2: a built-in site's home page by name (similarity >= 0.8) | null
 *   platform(words)              the platform id of an "on {platform}" blank ("twitter" → "x") | null
 *   handleUrl(platformId, words) a profile address; the handle is the joined words, [a-z0-9_], within the platform's length | null
 *   comUrl(words)                step 3 candidate { host, url } for <joined words>.com | null; null when the words end in
 *                                a spoken ending ("youtube com" is step 0's, never youtubecom.com)
 *   searchUrl(text)              step 6: the Google search page
 *   firstResultUrl(text)         step 5: DuckDuckGo's "first result" (backslash prefix)
 *   nicknameUrl(url)             a saved website nickname's address made safe | null
 *   SITES                        src/main/web-sites.json: { sites: [{ name, words, url }], platforms: { id: { words, url, min, max } } }
 */
const { normalise, similarity } = require('./voice-match');
const SITES = require('./web-sites.json');

// Same threshold as pc-match MIN_SIM; repeated here on purpose (see the note above).
const MIN_SIM = 0.8;
const SPOKEN_TLDS = new Set(['com', 'net', 'org', 'tv', 'gg', 'io', 'ca']);
const MAX_NICKNAME_URL = 300;

function hostOk(host) {
    if (typeof host !== 'string' || !host || host.length > 253) return false;
    if (host === 'localhost' || host.endsWith('.localhost')) return false;
    const labels = host.split('.');
    if (labels.length < 2) return false;
    for (const l of labels) {
        if (!l || l.length > 63 || !/^[a-z0-9-]+$/.test(l) || l.startsWith('-') || l.endsWith('-')) return false;
    }
    return /^(?:[a-z]{2,63}|xn--[a-z0-9-]+)$/.test(labels[labels.length - 1]);
}

function joinWords(words) {
    return normalise(words).replace(/[^a-z0-9-]/g, '');
}

/** How many of the last words are a spoken ending: 2 for "co uk", 1 for com net org tv gg io ca, else 0. */
function endingWords(heard) {
    const n = heard.length;
    if (n >= 2 && heard[n - 2] === 'co' && heard[n - 1] === 'uk') return 2;
    return n >= 1 && SPOKEN_TLDS.has(heard[n - 1]) ? 1 : 0;
}

const SCHEME_WORDS = new Set(['http', 'https', 'www']);

/** "orsokuma com" (Whisper's "orsokuma.com" after normalise): the name joined, then the ending. */
function dotlessAddress(heard) {
    const end = endingWords(heard);
    if (!end || heard.length < 2) return null;
    let a = 0;
    while (a < heard.length - end && SCHEME_WORDS.has(heard[a])) a += 1;
    const name = heard.slice(a, heard.length - end).join('');
    if (!name) return null;
    const host = `${name}.${heard.slice(heard.length - end).join('.')}`;
    return hostOk(host) ? `https://${host}` : null;
}


function spokenAddress(words, { dotless = true } = {}) {
    const heard = normalise(words).split(' ');
    if (!heard.includes('dot')) return dotless ? dotlessAddress(heard.filter(Boolean)) : null;
    const parts = [];
    let cur = [];
    for (const w of heard) {
        if (w === 'dot') { parts.push(cur.join('')); cur = []; } else cur.push(w);
    }
    parts.push(cur.join(''));
    if (parts.length < 2 || parts.some((p) => !p)) return null;
    const last = parts[parts.length - 1];
    const coUk = parts.length >= 3 && last === 'uk' && parts[parts.length - 2] === 'co';
    if (!coUk && !SPOKEN_TLDS.has(last)) return null;
    const host = parts.join('.');
    return hostOk(host) ? `https://${host}` : null;
}

/** The best entry of a list of { words } at least MIN_SIM alike to what was heard (spaced and joined forms), or null. */
function bestEntry(words, entries) {
    const spaced = normalise(words);
    if (!spaced) return null;
    const joined = spaced.replace(/ /g, '');
    let best = null;
    let bestScore = 0;
    for (const e of Array.isArray(entries) ? entries : []) {
        for (const w of Array.isArray(e && e.words) ? e.words : []) {
            const n = normalise(w);
            if (!n) continue;
            const s = Math.max(similarity(spaced, n), similarity(joined, n.replace(/ /g, '')));
            if (s >= MIN_SIM && s > bestScore) { best = e; bestScore = s; }
        }
    }
    return best;
}

function builtIn(words, sites = SITES) {
    const e = bestEntry(words, sites && sites.sites);
    return e ? e.url : null;
}

function platform(words) {
    const list = Object.entries(SITES.platforms).map(([id, p]) => ({ id, words: p.words }));
    const e = bestEntry(words, list);
    return e ? e.id : null;
}

function handleUrl(platformId, words) {
    const p = Object.prototype.hasOwnProperty.call(SITES.platforms, platformId) ? SITES.platforms[platformId] : null;
    if (!p) return null;
    const h = joinWords(words).replace(/[^a-z0-9_]/g, '');
    if (h.length < p.min || h.length > p.max) return null;
    return p.url.replace('{h}', h);
}

function comUrl(words) {
    if (endingWords(normalise(words).split(' ').filter(Boolean))) return null;
    const name = joinWords(words);
    if (!name || name === 'localhost') return null;
    const host = `${name}.com`;
    return hostOk(host) ? { host, url: `https://${host}` } : null;
}

const encode = (text) => encodeURIComponent(String(text ?? '').toWellFormed());
const searchUrl = (text) => `https://www.google.com/search?q=${encode(text)}`;
const firstResultUrl = (text) => `https://duckduckgo.com/?q=%5C${encode(text)}`;

function nicknameUrl(url) {
    const typed = typeof url === 'string' ? url.trim() : '';
    if (!typed || typed.length > MAX_NICKNAME_URL || /[\s\\\u0000-\u001f]/.test(typed)) return null;
    const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(typed);
    let address = typed;
    if (scheme) {
        if (!/^https?:\/\//i.test(typed)) return null;
    } else {
        address = `https://${typed}`;
    }
    let u;
    try { u = new URL(address); } catch { return null; }
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
    if (!hostOk(u.hostname)) return null;
    return address;
}

module.exports = { hostOk, joinWords, spokenAddress, builtIn, platform, handleUrl, comUrl, searchUrl, firstResultUrl, nicknameUrl, SITES };
