/*
 * Stream bot wave 3 (W3.8, V22): a Twitch viewer's pronouns from the public pronouns service by alejo.io (the one the
 * "Chat Pronouns" browser extension and Streamer.bot use). No key, no account; only the viewer's Twitch login is sent, and
 * only when an automation's text uses one of the variables below.
 *
 *   GET https://api.pronouns.alejo.io/v1/pronouns           { sheher: { name, subject: 'She', object: 'Her', singular }, … }
 *   GET https://api.pronouns.alejo.io/v1/users/<login>      { channel_login, pronoun_id, alt_pronoun_id } (404: not set)
 *
 *   createPronouns({ fetchImpl, now }) → { lookup(login) → { pronouns, subject, object } | null, vars }
 *     vars: registerTemplateVars input for {user.pronouns} ("She/Her", "He/They", "Any"), {user.pronoun.subject},
 *     {user.pronoun.object}. Empty for Kick and YouTube viewers and for viewers who have not set any.
 * Cached: the list for a day, each viewer for an hour (misses too), at most 5000 viewers. A slow or failed call renders empty.
 * Tested in tests/stream-bot-wave3.test.js.
 */
const BASE = 'https://api.pronouns.alejo.io/v1';
const LOGIN = /^[a-z0-9_]{1,25}$/;
const USER_MS = 60 * 60_000;
const LIST_MS = 24 * 60 * 60_000;

export const PRONOUN_NAMES = Object.freeze(['user.pronouns', 'user.pronoun.subject', 'user.pronoun.object']);

/** The display text for a pronoun set and an optional second one (pure). */
export function pronounText(list, id, altId) {
    const a = list?.[id];
    if (!a) return null;
    const b = altId ? list?.[altId] : null;
    const text = b ? `${a.subject}/${b.subject}` : a.singular ? a.subject : `${a.subject}/${a.object}`;
    return { pronouns: text, subject: String(a.subject || ''), object: String(a.object || '') };
}

export function createPronouns({ fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 2500 } = {}) {
    let list = null;
    let listAt = 0;
    const users = new Map();   // login → { at, value }
    async function getJson(url) {
        const r = await fetchImpl(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (r.status === 404) return null;
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
    }
    async function pronounList() {
        if (list && now() - listAt < LIST_MS) return list;
        const l = await getJson(`${BASE}/pronouns`);
        if (l && typeof l === 'object') { list = l; listAt = now(); }
        return list;
    }
    async function lookup(login) {
        const l = String(login || '').toLowerCase();
        if (!LOGIN.test(l)) return null;
        const hit = users.get(l);
        if (hit && now() - hit.at < USER_MS) return hit.value;
        let value = null;
        try {
            const [u, all] = await Promise.all([getJson(`${BASE}/users/${l}`), pronounList()]);
            value = u ? pronounText(all, u.pronoun_id, u.alt_pronoun_id) : null;
        } catch { return null; }   // not cached: try again next time
        if (users.size > 5000) users.clear();
        users.set(l, { at: now(), value });
        return value;
    }
    const empty = { 'user.pronouns': '', 'user.pronoun.subject': '', 'user.pronoun.object': '' };
    return {
        lookup,
        vars: {
            names: PRONOUN_NAMES,
            vars: [
                { token: '{user.pronouns}', description: 'Twitch: the viewer\'s pronouns, such as She/Her or They/Them (from pronouns.alejo.io; empty when not set)' },
                { token: '{user.pronoun.subject}', description: 'Twitch: the first word of their pronouns, such as They' },
                { token: '{user.pronoun.object}', description: 'Twitch: the second word, such as Them' },
            ],
            async values({ ev, template }) {
                if (!/\{user\.pronoun/i.test(String(template || ''))) return {};
                if (ev?.platform !== 'twitch' || !ev.user?.login) return empty;
                const v = await lookup(ev.user.login);
                return v ? { 'user.pronouns': v.pronouns, 'user.pronoun.subject': v.subject, 'user.pronoun.object': v.object } : empty;
            },
        },
    };
}

export default { createPronouns, pronounText, PRONOUN_NAMES };
