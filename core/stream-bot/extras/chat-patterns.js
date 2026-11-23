/*
 * Stream bot wave 3 (W3.8, E30): emote combos and emote pyramids, as per-channel state machines over chat (Twitch and Kick).
 *
 *   createChatPatterns({ raise, now, comboGapMs })
 *     onChat(profileId, ev)   every published chat event; raises:
 *       chat.combo            when a run of messages that are just the same one word (an emote) from 2 or more people ends:
 *                             amount = messages in the run, metadata { emote, count, people }. Only runs of 2 or more.
 *       chat.pyramid          one person built 1, 2, … N, … 2, 1 of the same word (N at least 3): amount = N
 *       chat.pyramid_broken   someone else chatted in the middle of a pyramid at least 3 wide: the breaker is the viewer,
 *                             metadata.builder the builder
 *
 * A word is the message's only token, or (for pyramids) every token the same. Kick's emote codes ([emote:123:name]) count by
 * their name. Nothing is stored; state is per channel in memory and dropped after 2 minutes without chat.
 * Tested in tests/stream-bot-wave3.test.js.
 */

const PLATFORMS = new Set(['twitch', 'kick']);
const MAX_WORD = 60;
const STALE_MS = 2 * 60_000;

/** The tokens of a message, Kick emote codes reduced to their names. */
export function tokens(text) {
    return String(text ?? '').replace(/\[emote:\d+:([^\]]{1,60})\]/g, ' $1 ').trim().split(/\s+/).filter(Boolean);
}
/** The single repeated word of a message and how many times, or null ("Kappa Kappa Kappa" → { word: 'Kappa', n: 3 }). */
export function repeated(text) {
    const t = tokens(text);
    if (!t.length || t.length > 50 || t[0].length > MAX_WORD || t[0].startsWith('!')) return null;
    return t.every((x) => x === t[0]) ? { word: t[0], n: t.length } : null;
}

export function createChatPatterns({ raise, now = () => Date.now(), comboGapMs = 30_000 } = {}) {
    const state = new Map();   // `${pid}:${platform}:${channel}` → { combo, pyramid, at }

    function sweep() {
        if (state.size < 500) return;
        const t = now();
        for (const [k, st] of state) if (t - st.at > STALE_MS) state.delete(k);
    }
    const fire = (pid, ev, type, extra) => {
        try {
            raise(pid, { platform: ev.platform, type, channelId: ev.channelId ?? null, user: extra.user ?? null, amount: extra.amount, currency: extra.currency,
                message: extra.message, metadata: extra.metadata, raw: null, occurredAt: new Date(now()), dedupeKey: null, internal: true });
        } catch { /* best effort */ }
    };

    function endCombo(pid, ev, st) {
        const c = st.combo;
        st.combo = null;
        if (c && c.count >= 2 && c.people.size >= 2) {
            fire(pid, ev, 'chat.combo', { amount: c.count, currency: 'messages', message: c.word, metadata: { emote: c.word, count: c.count, people: c.people.size } });
        }
    }

    function onChat(profileId, ev) {
        if (!ev || ev.type !== 'chat' || !PLATFORMS.has(ev.platform) || ev.channelId == null || !ev.user) return;
        sweep();
        const key = `${profileId}:${ev.platform}:${ev.channelId}`;
        const st = state.get(key) || { combo: null, pyramid: null, at: 0 };
        state.set(key, st);
        const t = now();
        if (st.combo && t - st.at > comboGapMs) endCombo(profileId, ev, st);
        st.at = t;
        const who = String(ev.user.id || ev.user.login || ev.user.name || '');
        const rep = repeated(ev.message);

        // ── combo: messages that are exactly one word ──
        const single = rep && rep.n === 1 ? rep.word : null;
        if (st.combo && single === st.combo.word) { st.combo.count++; st.combo.people.add(who); }
        else {
            endCombo(profileId, ev, st);
            if (single) st.combo = { word: single, count: 1, people: new Set([who]) };
        }

        // ── pyramid: one person, widths 1, 2, … N … 1 ──
        const p = st.pyramid;
        if (p && who !== p.who) {
            if (p.peak >= 3) fire(profileId, ev, 'chat.pyramid_broken', { user: ev.user, amount: p.peak, currency: 'wide', message: p.word, metadata: { emote: p.word, width: p.peak, builder: p.name } });
            st.pyramid = null;
        }
        const q = st.pyramid;
        if (!rep) { if (q) st.pyramid = null; return; }
        if (!q) {
            st.pyramid = rep.n === 1 ? { who, name: ev.user.name || ev.user.login || '', word: rep.word, width: 1, peak: 1, down: false } : null;
            return;
        }
        if (rep.word !== q.word) { st.pyramid = rep.n === 1 ? { who, name: ev.user.name || '', word: rep.word, width: 1, peak: 1, down: false } : null; return; }
        if (!q.down && rep.n === q.width + 1) { q.width = rep.n; q.peak = rep.n; return; }
        if (rep.n === q.width - 1 && q.peak >= 2) {
            q.down = true;
            q.width = rep.n;
            if (rep.n === 1) {
                if (q.peak >= 3) fire(profileId, ev, 'chat.pyramid', { user: ev.user, amount: q.peak, currency: 'wide', message: q.word, metadata: { emote: q.word, width: q.peak } });
                st.pyramid = null;
            }
            return;
        }
        st.pyramid = rep.n === 1 ? { who, name: ev.user.name || '', word: rep.word, width: 1, peak: 1, down: false } : null;
    }

    return { onChat, _state: state };
}

export default { createChatPatterns, tokens, repeated };
