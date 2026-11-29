/*
 * Wave D detectors (pure, in memory, nothing stored):
 *
 *   emoteWords(text)                     the words of a chat line, as typed (emote names are case-sensitive)
 *   hasEmote(text, emotes)               does the line contain one of the chosen emotes (as a whole word)?
 *   createFloodDetector({ now })         #51 auto-clip: N lines with a chosen emote from at least P viewers within T seconds,
 *     .check(key, cfg, { text, login })  → { fire, count, people }   cfg { emotes[], count, windowSec, people, cooldownMin }
 *     .reset(key)                        after the cooldown the detector starts counting again (a fire empties the window)
 *   createComboTracker({ now })          #28 emote rain: the same emote N times within T seconds → one burst
 *     .add(key, name, { count, sec })    → true when it bursts (then that emote's run starts again)
 *   normaliseWord(text, cfg)             #55 top words: the word (or number) a line votes for, or null
 *   createWordVote({ now })              #55 a word vote per profile: start, stop, clear, add, top, view
 *   crossedTiers(tiers, before, after)   #59 goal tiers the goal reached on its way from `before` up to `after`
 *   tierView(tiers, current)             tiers as the goal bar draws them (reached or not)
 *
 * Tested in tests/wave-d-detectors.test.js.
 */

export const emoteWords = (text) => String(text || '').split(/\s+/).filter(Boolean).slice(0, 200);

export function hasEmote(text, emotes) {
    const set = emotes instanceof Set ? emotes : new Set(emotes || []);
    if (!set.size) return false;
    return emoteWords(text).some((w) => set.has(w));
}

export function createFloodDetector({ now = () => Date.now() } = {}) {
    const state = new Map();   // key -> { hits: [{ at, login }], lastFire }
    return {
        check(key, cfg, { text, login } = {}) {
            if (!cfg || !hasEmote(text, cfg.emotes)) return { fire: false, count: 0, people: 0 };
            const t = now();
            const st = state.get(key) || { hits: [], lastFire: -Infinity };
            const win = Math.max(1, Number(cfg.windowSec) || 10) * 1000;
            st.hits = st.hits.filter((h) => t - h.at <= win);
            st.hits.push({ at: t, login: String(login || '').toLowerCase() || `anon${st.hits.length}` });
            if (st.hits.length > 500) st.hits = st.hits.slice(-500);
            state.set(key, st);
            if (state.size > 5000) state.delete(state.keys().next().value);
            const people = new Set(st.hits.map((h) => h.login)).size;
            const count = st.hits.length;
            const cooled = t - st.lastFire >= Math.max(3, Number(cfg.cooldownMin) || 3) * 60_000;
            if (count >= Math.max(1, Number(cfg.count) || 1) && people >= Math.max(1, Number(cfg.people) || 1) && cooled) {
                st.lastFire = t;
                st.hits = [];
                return { fire: true, count, people };
            }
            return { fire: false, count, people };
        },
        reset(key) { state.delete(key); },
        _state: state,
    };
}

export function createComboTracker({ now = () => Date.now() } = {}) {
    const runs = new Map();   // key -> Map(name -> [times])
    return {
        add(key, name, { count = 5, sec = 8 } = {}) {
            if (!name || !(Number(count) >= 2)) return false;
            const t = now();
            const m = runs.get(key) || new Map();
            const list = (m.get(name) || []).filter((x) => t - x <= Number(sec) * 1000);
            list.push(t);
            if (list.length >= Number(count)) { m.delete(name); runs.set(key, m); return true; }
            m.set(name, list);
            if (m.size > 300) m.delete(m.keys().next().value);
            runs.set(key, m);
            if (runs.size > 5000) runs.delete(runs.keys().next().value);
            return false;
        },
        _runs: runs,
    };
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'of', 'to', 'is', 'it', 'in', 'on', 'i', 'you', 'lol', 'lmao']);
/** The word a chat line votes for: the first word (letters and numbers only, lower case), or the first whole number. */
export function normaliseWord(text, { mode = 'words', minLength = 2, ignore = [] } = {}) {
    const s = String(text || '').trim();
    if (!s || s.startsWith('!') || s.startsWith('/')) return null;
    if (mode === 'numbers') {
        const m = s.match(/(?:^|\s)(-?\d{1,9})(?=\s|$)/);
        return m ? String(Number(m[1])) : null;
    }
    const first = s.split(/\s+/)[0].normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}_'-]/gu, '').replace(/^['-]+|['-]+$/g, '');
    if (!first || first.length < Math.max(1, Number(minLength) || 1) || first.length > 25) return null;
    const skip = ignore instanceof Set ? ignore : new Set((ignore || []).map((x) => String(x).toLowerCase()));
    if (skip.has(first) || STOP.has(first)) return null;
    return first;
}

export function createWordVote({ now = () => Date.now() } = {}) {
    const votes = new Map();   // key -> { open, startedAt, endsAt, by: Map(login -> word), counts: Map(word -> n), total, cfg }
    const recount = (v) => { v.counts = new Map(); for (const w of v.by.values()) v.counts.set(w, (v.counts.get(w) || 0) + 1); };
    function top(key, n = 5) {
        const v = votes.get(key);
        if (!v) return [];
        return [...v.counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, Math.max(1, n)).map(([word, count]) => ({ word, count }));
    }
    return {
        start(key, { seconds = 0, cfg = {} } = {}) {
            const t = now();
            votes.set(key, { open: true, startedAt: t, endsAt: Number(seconds) > 0 ? t + Number(seconds) * 1000 : null, by: new Map(), counts: new Map(), total: 0, anon: 0, cfg });
            return votes.get(key);
        },
        stop(key) { const v = votes.get(key); if (!v || !v.open) return null; v.open = false; v.endsAt = now(); return { top: top(key, 10), total: v.total }; },
        clear(key) { votes.delete(key); },
        isOpen(key) { const v = votes.get(key); return !!(v && v.open); },
        /** A chat line → true when the ranking changed. */
        add(key, { login, text }) {
            const v = votes.get(key);
            if (!v || !v.open) return false;
            const word = normaliseWord(text, v.cfg);
            if (!word) return false;
            const who = v.cfg.onePerViewer === false || !login ? `#${v.anon++}` : String(login).toLowerCase();
            if (v.by.get(who) === word) return false;
            v.by.set(who, word);
            if (v.by.size > 20000) v.by.delete(v.by.keys().next().value);
            v.total++;
            recount(v);
            return true;
        },
        /** Votes whose time ran out: [key]. */
        due() { const t = now(); return [...votes.entries()].filter(([, v]) => v.open && v.endsAt && v.endsAt <= t).map(([k]) => k); },
        top,
        view(key, n = 10) {
            const v = votes.get(key);
            if (!v) return { open: false, words: [], voters: 0, endsAt: null };
            return { open: v.open, words: top(key, n), voters: v.by.size, endsAt: v.endsAt ? new Date(v.endsAt).toISOString() : null };
        },
        _votes: votes,
    };
}

export function crossedTiers(tiers, before, after) {
    const b = Number(before) || 0;
    const a = Number(after) || 0;
    if (!(a > b)) return [];
    return (Array.isArray(tiers) ? tiers : []).filter((t) => Number(t.at) > b && Number(t.at) <= a).sort((x, y) => x.at - y.at);
}

export function tierView(tiers, current) {
    return (Array.isArray(tiers) ? tiers : []).map((t) => ({ at: Number(t.at), label: String(t.label || ''), reached: (Number(current) || 0) >= Number(t.at) }));
}

export default { emoteWords, hasEmote, createFloodDetector, createComboTracker, normaliseWord, createWordVote, crossedTiers, tierView };
