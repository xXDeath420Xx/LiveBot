/*
 * The viewer line-up (the streamer's own play-with-viewers queue): the pure model. No database, no I/O. The only clock read is the
 * default timestamp of a new entry (Date.now()), which a caller can replace by passing `now`. Every reducer takes a state and returns a new one; nothing is mutated, so the callers (games.js, the dashboard
 * API) can run them inside one serialised read-modify-write per profile.
 *
 * State (stored in the profile settings under `viewerQueue`):
 *   { v: 2, open, playing: Entry[], list: Entry[] }
 *   playing = the group playing right now; list = the people waiting, first in line first.
 *   Entry   = { key, platform: 'twitch'|'kick'|'youtube'|'discord'|'manual', id: string|null, login, name, note, sub, at }
 *   discord = a member who joined in the Discord channel of the line-up panel (!join there, or the panel's Join button):
 *             id = their Discord user id, login = their username, name = their server display name (cleanDisplayName), never sub.
 *   key     = `${platform}:${id}`, or `manual:${login}` for someone a moderator typed in. The key is what the dashboard and the
 *             moderator commands use to point at a person, so a stale list position can never remove or move the wrong one.
 *
 * lineupOf(raw) reads the old shape `{ open, list }` (no key, no note, no playing group) as v2, so nothing has to be migrated.
 * YouTube entries are dropped 30 days after they joined (`at`; YouTube API Services: data from YouTube is kept 30 days at
 * most): lineupOf leaves them out, so every read hides them and every stored change writes the line-up without them, and
 * youtubeExpired(raw) tells a caller that an unchanged line-up still holds some (games.js then stores it anyway; the
 * nightly retention sweep, lineup-privacy.js sweepOldYoutube, cleans line-ups nobody touched).
 * Free for everyone on every platform: `sub` only orders the waiting list when the streamer turned "subscribers first" on, and
 * the caller never sets it for a YouTube viewer (YouTube policy III.F.3.c); a Discord member is never a subscriber.
 * Tested in tests/stream-bot-lineup.test.js.
 */

export const LINEUP_CAP = 500; // playing + list
export const PLAYING_CAP = 100;
export const NOTE_MAX = 80;
export const NAME_MAX = 25;

const PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube', 'discord', 'manual']);
const NO_SUB = new Set(['youtube', 'discord']); // never ahead of the line: YouTube policy III.F.3.c; Discord has no subscribers
const NAME_RE = new RegExp(`^[\\p{L}\\p{N}_.\\- ]{1,${NAME_MAX}}$`, 'u');
const LINK_RE = /https?:\/\/|www\.|discord(?:app)?\.(?:gg|com)\/|\b[a-z0-9-]+\.(?:com|net|org|gg|tv|io|ly|me)\b/i;
const DISPLAY_MAX = 60;
// Invisible "filler" letters that are not \p{Cf} (Hangul fillers, the half-width Hangul filler, the blank Braille pattern):
// a note made only of them would look empty on the panel and in chat.
const FILLERS_RE = /[\u115F\u1160\u3164\uFFA0\u2800]/gu;
export const YOUTUBE_KEEP_DAYS = 30;
const YOUTUBE_KEEP_MS = YOUTUBE_KEEP_DAYS * 86_400_000;

export const entryKey = (platform, id) => `${platform}:${id}`;
export const playingToken = (state) => state.playing.map((e) => e.key).join(',');

/** A viewer's note: one plain line, 80 characters at most, no links. `{ ok, note }` or `{ ok: false, error }`. */
export function cleanNote(text) {
    let s = typeof text === 'string' ? text : (text === null || text === undefined ? '' : String(text));
    s = s.normalize('NFKC').replace(/\s/gu, ' ').replace(/[\p{Cc}\p{Cf}<>]/gu, '').replace(FILLERS_RE, '').replace(/\s+/g, ' ').trim();
    if (LINK_RE.test(s)) return { ok: false, error: 'Leave links out of your note.' };
    if (s.length > NOTE_MAX) {
        s = s.slice(0, NOTE_MAX);
        if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1);
        s = s.trim();
    }
    return { ok: true, note: s };
}

/** A name a moderator types in with `!add`: letters, digits, _ . - and spaces, 1-25 characters, a leading @ dropped, nothing that looks like a link; else null. */
export function cleanAddName(text) {
    const s = String(text ?? '').trim().replace(/^@/, '').trim();
    return NAME_RE.test(s) && !LINK_RE.test(s) ? s : null;
}

/**
 * A Discord display name as the line-up shows it: one plain line (like a note: no control, format or filler characters),
 * at most 60 characters, never starting with / or . (so it can never read as a Twitch or Kick chat command when a reply
 * names it); nothing left, or something that looks like a link, gives `fallback` (their username) cleaned the same way,
 * else 'Discord member'.
 */
export function cleanDisplayName(text, fallback = '') {
    const one = (v) => {
        let s = String(v ?? '').normalize('NFKC').replace(/\s/gu, ' ').replace(/[\p{Cc}\p{Cf}<>]/gu, '').replace(FILLERS_RE, '').replace(/\s+/g, ' ').trim()
            .replace(/^[/.\s]+/u, '');
        if (s.length > DISPLAY_MAX) { s = s.slice(0, DISPLAY_MAX); if (/[\ud800-\udbff]$/.test(s)) s = s.slice(0, -1); s = s.trim(); }
        return s && !LINK_RE.test(s) ? s : '';
    };
    return one(text) || one(fallback) || 'Discord member';
}

const noteOrEmpty = (v) => { const r = cleanNote(v); return r.ok ? r.note : ''; };
const str = (v) => (v === null || v === undefined ? '' : String(v));

/** One stored entry, old or new shape, as a clean Entry; null when it cannot be told apart from nobody. */
function normEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const platform = PLATFORMS.includes(raw.platform) ? raw.platform : null;
    if (!platform) return null;
    const login = str(raw.login).toLowerCase();
    const name = str(raw.name || raw.login).slice(0, DISPLAY_MAX);
    let id = null; let key;
    if (platform === 'manual') {
        const l = login || name.toLowerCase();
        if (!l) return null;
        key = entryKey('manual', l);
        return { key, platform, id, login: l, name: name || l, note: noteOrEmpty(raw.note), sub: false, at: str(raw.at) };
    }
    id = raw.id === null || raw.id === undefined || raw.id === '' ? null : String(raw.id);
    if (id === null) return null;
    key = entryKey(platform, id);
    return { key, platform, id, login, name: name || login, note: noteOrEmpty(raw.note), sub: !NO_SUB.has(platform) && raw.sub === true, at: str(raw.at) };
}

const nowMs = (now) => {
    const t = typeof now === 'function' ? now() : now;
    return t === null || t === undefined || !Number.isFinite(Number(t)) ? Date.now() : Number(t);
};
/** A YouTube entry that joined before `cutoff` (now minus 30 days). An unreadable time is not judged (the code always writes one). */
const tooOld = (e, cutoff) => { if (e.platform !== 'youtube') return false; const t = Date.parse(e.at); return Number.isFinite(t) && t < cutoff; };

/** How many YouTube entries in what is stored are past the 30 days (they are left out by lineupOf). */
export function youtubeExpired(raw, { now } = {}) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const cutoff = nowMs(now) - YOUTUBE_KEEP_MS;
    let n = 0;
    for (const arr of [r.playing, r.list]) for (const item of Array.isArray(arr) ? arr : []) { const e = normEntry(item); if (e && tooOld(e, cutoff)) n += 1; }
    return n;
}

/** Whatever is stored under `viewerQueue` (nothing, the old `{ open, list }`, or v2) as a v2 state; `now` (ms or a clock) for the YouTube 30 days. */
export function lineupOf(raw, { now } = {}) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const cutoff = nowMs(now) - YOUTUBE_KEEP_MS;
    const seen = new Set();
    const take = (arr, limit) => {
        const out = [];
        for (const item of Array.isArray(arr) ? arr : []) {
            if (out.length >= limit) break;
            const e = normEntry(item);
            if (!e || seen.has(e.key) || tooOld(e, cutoff)) continue;
            seen.add(e.key); out.push(e);
        }
        return out;
    };
    const playing = take(r.playing, PLAYING_CAP);
    const list = take(r.list, LINEUP_CAP - playing.length);
    return { v: 2, open: r.open === true, playing, list };
}

export function toStored(state) {
    return { v: 2, open: state.open === true, playing: state.playing.map((e) => ({ ...e })), list: state.list.map((e) => ({ ...e })) };
}

const make = (state, patch) => ({ v: 2, open: state.open, playing: state.playing, list: state.list, ...patch });
const total = (state) => state.playing.length + state.list.length;
const nowIso = (now) => new Date(typeof now === 'function' ? now() : (now ?? Date.now())).toISOString();

/** `!join`: a new entry goes to the back (or behind the last subscriber); a known viewer may only change their note. */
export function join(state, entry, { max = 50, subsFirst = false, requireNote = false, now } = {}) {
    const platform = entry?.platform; const id = entry?.id === undefined || entry?.id === null ? null : String(entry.id);
    const key = entryKey(platform, id);
    const pi = state.playing.findIndex((e) => e.key === key);
    if (pi >= 0) return { state, changed: false, result: 'playing', spot: pi + 1 };
    const note = noteOrEmpty(entry?.note);
    const li = state.list.findIndex((e) => e.key === key);
    if (li >= 0) {
        if (note && note !== state.list[li].note) {
            const list = state.list.map((e, i) => (i === li ? { ...e, note } : e));
            return { state: make(state, { list }), changed: true, result: 'updated', spot: li + 1 };
        }
        return { state, changed: false, result: 'already', spot: li + 1 };
    }
    if (!state.open) return { state, changed: false, result: 'closed', spot: null };
    if (state.list.length >= Math.min(max, LINEUP_CAP) || total(state) >= LINEUP_CAP) return { state, changed: false, result: 'full', spot: null };
    if (requireNote && !note) return { state, changed: false, result: 'need_note', spot: null };
    const sub = !NO_SUB.has(platform) && entry?.sub === true;
    const e = normEntry({ ...entry, id, note, sub, at: entry?.at || nowIso(now) });
    if (!e) return { state, changed: false, result: 'closed', spot: null };
    let at = state.list.length;
    if (subsFirst && sub) { at = state.list.findIndex((x) => !x.sub); if (at < 0) at = state.list.length; }
    const list = [...state.list.slice(0, at), e, ...state.list.slice(at)];
    return { state: make(state, { list }), changed: true, result: 'joined', spot: at + 1 };
}

export function removeKey(state, key) {
    const pi = state.playing.findIndex((e) => e.key === key);
    if (pi >= 0) return { state: make(state, { playing: state.playing.filter((_, i) => i !== pi) }), changed: true, entry: state.playing[pi] };
    const li = state.list.findIndex((e) => e.key === key);
    if (li >= 0) return { state: make(state, { list: state.list.filter((_, i) => i !== li) }), changed: true, entry: state.list[li] };
    return { state, changed: false, entry: null };
}

export const leave = (state, { platform, id }) => removeKey(state, entryKey(platform, id));

/** A moderator typing a name: the login of a viewer or the name of someone added by hand, any case, a leading @ ignored. */
export function findByName(state, text) {
    const t = String(text ?? '').trim().replace(/^@/, '').toLowerCase();
    if (!t) return null;
    return [...state.playing, ...state.list].find((e) => e.login === t || e.name.toLowerCase() === t) || null;
}

const sizeOf = (size) => Math.min(PLAYING_CAP, Math.max(1, Math.round(Number(size)) || 1));
const stale = (state, expect) => expect !== undefined && expect !== null && expect !== playingToken(state);

/** The group that was playing is done; the next `size` people from the front of the line play. `expect` = the playing token the caller saw. */
export function nextGroup(state, size, { expect } = {}) {
    if (stale(state, expect)) return { state, changed: false, done: [], playing: state.playing, stale: true };
    const n = sizeOf(size);
    const playing = state.list.slice(0, n);
    const done = state.playing;
    if (!done.length && !playing.length) return { state, changed: false, done: [], playing: [], stale: false };
    return { state: make(state, { playing, list: state.list.slice(n) }), changed: true, done, playing, stale: false };
}

/** Like next, but the group that was playing goes to the back of the line instead of leaving. */
export function rotate(state, size, { expect } = {}) {
    if (stale(state, expect)) return { state, changed: false, back: [], playing: state.playing, stale: true };
    const n = sizeOf(size);
    const queue = [...state.list, ...state.playing];
    const playing = queue.slice(0, n);
    const list = queue.slice(n);
    const back = state.playing;
    const same = playing.length === state.playing.length && playing.every((e, i) => e.key === state.playing[i].key);
    if (same) return { state, changed: false, back: [], playing: state.playing, stale: false };
    return { state: make(state, { playing, list }), changed: true, back, playing, stale: false };
}

/** Put `key` at `spot` (1-based, clamped) in the waiting list; someone playing goes back into line. */
export function moveTo(state, key, spot) {
    const pi = state.playing.findIndex((e) => e.key === key);
    const li = state.list.findIndex((e) => e.key === key);
    if (pi < 0 && li < 0) return { state, changed: false, entry: null, spot: null };
    const entry = pi >= 0 ? state.playing[pi] : state.list[li];
    const rest = state.list.filter((e) => e.key !== key);
    const want = Math.min(rest.length + 1, Math.max(1, Math.round(Number(spot)) || 1));
    const list = [...rest.slice(0, want - 1), entry, ...rest.slice(want - 1)];
    if (li >= 0 && li === want - 1) return { state, changed: false, entry, spot: want };
    const playing = pi >= 0 ? state.playing.filter((_, i) => i !== pi) : state.playing;
    return { state: make(state, { playing, list }), changed: true, entry, spot: want };
}

/** Pull someone out of the line straight into the playing group. */
export function toPlaying(state, key) {
    const li = state.list.findIndex((e) => e.key === key);
    if (li < 0 || state.playing.length >= PLAYING_CAP) return { state, changed: false, entry: null };
    const entry = state.list[li];
    return { state: make(state, { playing: [...state.playing, entry], list: state.list.filter((_, i) => i !== li) }), changed: true, entry };
}

/** `!add <name> [note]`: someone with no chat account of their own (or not here right now), at the back of the line. */
export function addManual(state, { name, note } = {}, { now } = {}) {
    const clean = cleanAddName(name);
    if (!clean) return { state, changed: false, result: 'bad_name', spot: null };
    const key = entryKey('manual', clean.toLowerCase());
    const pi = state.playing.findIndex((e) => e.key === key);
    if (pi >= 0) return { state, changed: false, result: 'already', spot: pi + 1 };
    const li = state.list.findIndex((e) => e.key === key);
    if (li >= 0) return { state, changed: false, result: 'already', spot: li + 1 };
    if (total(state) >= LINEUP_CAP) return { state, changed: false, result: 'full', spot: null };
    const e = { key, platform: 'manual', id: null, login: clean.toLowerCase(), name: clean, note: noteOrEmpty(note), sub: false, at: nowIso(now) };
    return { state: make(state, { list: [...state.list, e] }), changed: true, result: 'added', spot: state.list.length + 1 };
}

export function positionOf(state, { platform, id }) {
    const key = entryKey(platform, id);
    const pi = state.playing.findIndex((e) => e.key === key);
    if (pi >= 0) return { where: 'playing', spot: pi + 1, total: state.playing.length };
    const li = state.list.findIndex((e) => e.key === key);
    if (li >= 0) return { where: 'list', spot: li + 1, total: state.list.length };
    return null;
}

export function setOpen(state, open) {
    const o = open === true;
    return o === state.open ? { state, changed: false } : { state: make(state, { open: o }), changed: true };
}

export function clearAll(state) {
    if (!state.playing.length && !state.list.length) return { state, changed: false };
    return { state: make(state, { playing: [], list: [] }), changed: true };
}
