/*
 * Go-live announcement templates (2026-11-23): the one list of {placeholders}, the check run when a template
 * is saved, and the renderer every announcement uses.
 *
 * Used for the server default (guilds.announcement_message), every subscription's custom_message (single
 * streamers, team members, CSV import, TikTok creators) and the dashboard previews / test alert.
 *
 * Why: an admin typed `{GarudaOne0} is Flying High! {https://twitch.tv/garudaone0}` as a server default, so every
 * streamer's go-live in that server showed one person's name and link with the braces visible. Saving now
 * rejects an unknown {token} (with a "did you mean" hint), and rendering a bad template that is already stored
 * swaps a URL-looking {token} for the real {url} and drops the braces of any other unknown one.
 *
 * This file has no imports on purpose: the dashboard serves it unchanged to the browser at
 * /js/announce-template.js, so the live preview uses exactly this code.
 */

export const ANNOUNCE_PLACEHOLDERS = Object.freeze([
    Object.freeze({ key: 'streamer', label: "the streamer's name" }),
    Object.freeze({ key: 'username', label: "the streamer's name (same as {streamer})" }),
    Object.freeze({ key: 'platform', label: 'the platform, such as Twitch' }),
    Object.freeze({ key: 'url', label: 'the link to the stream' }),
    Object.freeze({ key: 'title', label: 'the stream title' }),
    Object.freeze({ key: 'game', label: 'the game or category' }),
    Object.freeze({ key: 'everyone', label: 'an @everyone ping' }),
]);

/** TikTok creators' message is also the new-video post text (jobs/tiktok-video-checker.js), which fills these too. */
export const TIKTOK_EXTRA_PLACEHOLDERS = Object.freeze([
    Object.freeze({ key: 'description', label: 'the video caption (new-video posts)' }),
    Object.freeze({ key: 'here', label: 'an @here ping' }),
]);

const TOKEN_RE = /\{([^{}]*)\}/g;

// Words people type for a placeholder that has another name.
const ALIASES = Object.freeze({
    name: 'streamer', user: 'streamer', channel: 'streamer', login: 'streamer', displayname: 'streamer',
    display_name: 'streamer', streamername: 'streamer', streamer_name: 'streamer', streamers: 'streamer',
    link: 'url', stream_url: 'url', streamurl: 'url', stream_link: 'url', streamlink: 'url',
    category: 'game', stream_title: 'title',
});

/** The placeholder keys valid for a template; `{ tiktok: true }` adds the TikTok video ones. */
export function placeholderKeys({ tiktok = false } = {}) {
    const list = tiktok ? [...ANNOUNCE_PLACEHOLDERS, ...TIKTOK_EXTRA_PLACEHOLDERS] : ANNOUNCE_PLACEHOLDERS;
    return list.map(p => p.key);
}

/** "{streamer}, {username}, ..." for messages and hints. */
export function placeholderListText(opts) {
    return placeholderKeys(opts).map(k => `{${k}}`).join(', ');
}

/** True for text that is a link: https://..., www...., or twitch.tv/name. */
export function looksLikeUrl(text) {
    const t = String(text == null ? '' : text).trim();
    return /^(https?:\/\/|www\.)\S+$/i.test(t) || /^[a-z0-9-]+(\.[a-z0-9-]+)+\/\S*$/i.test(t);
}

function looksLikeName(text) {
    return /^@?[A-Za-z0-9_][A-Za-z0-9_.-]{0,39}$/.test(text);
}

function distance(a, b) {
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let diag = prev[0];
        prev[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const keep = prev[j];
            prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
            diag = keep;
        }
    }
    return prev[b.length];
}

/**
 * The placeholder an unknown {token} most likely meant, or null: a known alias ({name} -> streamer), a link
 * (-> url), a near typo ({streamr} -> streamer), or anything that looks like a channel name (-> streamer).
 */
export function suggestPlaceholder(token, opts) {
    const raw = String(token == null ? '' : token).trim();
    const lower = raw.toLowerCase().replace(/^@/, '');
    const keys = placeholderKeys(opts);
    if (!lower) return null;
    if (keys.includes(lower)) return lower;
    if (ALIASES[lower] && keys.includes(ALIASES[lower])) return ALIASES[lower];
    if (looksLikeUrl(raw)) return 'url';
    let best = null, bestDistance = Infinity;
    for (const k of keys) {
        const d = distance(lower, k);
        if (d < bestDistance) { best = k; bestDistance = d; }
    }
    if (best && bestDistance <= (lower.length <= 3 ? 1 : 2)) return best;
    if (looksLikeName(raw)) return 'streamer';
    return null;
}

/** The first brace problem: 'unclosed' ({ with no }), 'unopened' (} with no {), 'nested' ({{), or null. */
export function braceProblem(text) {
    let open = false;
    for (const ch of String(text == null ? '' : text)) {
        if (ch === '{') { if (open) return 'nested'; open = true; }
        else if (ch === '}') { if (!open) return 'unopened'; open = false; }
    }
    return open ? 'unclosed' : null;
}

/** Every {token} whose name is not a placeholder, once each, in order. */
export function unknownTokens(text, opts) {
    const keys = new Set(placeholderKeys(opts));
    const out = [];
    for (const m of String(text == null ? '' : text).matchAll(TOKEN_RE)) {
        const inner = m[1];
        if (!keys.has(inner.trim().toLowerCase()) && !out.includes(inner)) out.push(inner);
    }
    return out;
}

const clipToken = (t) => (t.length > 40 ? `${t.slice(0, 39)}…` : t);

/**
 * Check a template before it is saved. Returns { ok: true } or { ok: false, error, problems } where `error` is
 * one sentence-level message for the admin (it names the bad tokens, a likely fix, and every valid placeholder)
 * and `problems` is [{ token, suggestion }]. An empty template is fine (it means "no text line").
 * `{ tiktok: true }` also accepts {description} and {here}.
 */
export function validateAnnounceTemplate(text, opts) {
    const value = String(text == null ? '' : text);
    if (!value.trim()) return { ok: true };
    const valid = `Valid placeholders: ${placeholderListText(opts)}.`;
    const braces = braceProblem(value);
    if (braces) {
        const what = braces === 'unopened' ? 'a `}` with no `{` before it'
            : braces === 'nested' ? 'a `{` inside another `{ }`'
                : 'a `{` with no `}` after it';
        return {
            ok: false,
            problems: [],
            braces,
            error: `The message has ${what}. A placeholder is one word in braces, such as \`{streamer}\`. ${valid}`,
        };
    }
    const unknown = unknownTokens(value, opts);
    if (!unknown.length) return { ok: true };
    const problems = unknown.map(token => ({ token, suggestion: suggestPlaceholder(token, opts) }));
    const lines = problems.slice(0, 5).map(({ token, suggestion }) =>
        `\`{${clipToken(token)}}\` isn't a placeholder.${suggestion ? ` Did you mean \`{${suggestion}}\`?` : ''}`);
    if (problems.length > 5) lines.push(`(${problems.length - 5} more.)`);
    return { ok: false, problems, error: `${lines.join(' ')} ${valid}` };
}

/**
 * Fill a template. `vars` maps placeholder names to their (already escaped) text; names match case-insensitively
 * and ignore spaces inside the braces. Values are inserted as typed and are not scanned again.
 *
 * Safety net for templates stored before validation: an unknown {token} that looks like a link becomes vars.url,
 * any other unknown {token} loses its braces. `onUnknown(tokens)` is called once with the unknown tokens.
 */
export function renderAnnounceTemplate(template, vars = {}, { onUnknown } = {}) {
    if (!template) return '';
    const lookup = Object.create(null);
    for (const [k, v] of Object.entries(vars || {})) lookup[k.toLowerCase()] = v == null ? '' : String(v);
    const unknown = [];
    const out = String(template).replace(TOKEN_RE, (whole, inner) => {
        const key = inner.trim().toLowerCase();
        if (key in lookup) return lookup[key];
        unknown.push(inner);
        if (looksLikeUrl(inner) && 'url' in lookup) return lookup.url;
        return inner;
    });
    if (unknown.length && typeof onUnknown === 'function') {
        try { onUnknown(unknown); } catch { /* a logging hook never stops an announcement */ }
    }
    return out;
}

/**
 * True the first time `key` is seen on a UTC day (then false until the next day), so a bad stored template is
 * logged once per guild per day instead of on every go-live. Server side only; the map holds one entry per key.
 */
const seenOn = new Map();
export function firstTodayFor(key, now = Date.now()) {
    const day = new Date(now).toISOString().slice(0, 10);
    if (seenOn.get(key) === day) return false;
    seenOn.set(key, day);
    return true;
}

/** Sample values for previews. */
export const SAMPLE_VARS = Object.freeze({
    streamer: 'SampleStreamer', username: 'SampleStreamer', platform: 'Twitch', url: 'https://twitch.tv/samplestreamer',
    title: 'Sample stream title', game: 'Just Chatting', everyone: '@everyone',
    description: 'Sample video caption', here: '@here',
});
