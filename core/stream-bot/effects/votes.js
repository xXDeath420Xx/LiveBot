/*
 * Stream bot Wave C: the game vote (gap #39, "what should I play next", with the pass-2 refinement: long-running, days if
 * wanted, and a list of games that are never offered). Viewers type !gamevote 2 or !gamevote <name> in Twitch, Kick or YouTube
 * chat; one vote per viewer, a new vote replaces the old one. Votes award nothing, so YouTube viewers can vote too.
 *
 * It raises the same events as a Twitch poll (poll.begin, poll.progress at most every 10 s, poll.end; metadata
 * { title, choices: [{ title, votes }], winner, status, id, gameVote: true }), so the existing poll overlay and any automation on
 * "Poll ended" show and use it. The state (games, votes, end time) is kept in the profile settings (`gameVote`), written at most
 * every 10 seconds, so a vote that runs for days survives restarts.
 *
 *   createGameVotes({ store, raise, say, now })
 *     start(profile, value)          value from settings.js cleanVote → { ok, id } (one vote per profile at a time)
 *     end(profile, status)           'completed' | 'canceled' → { ok, winner }
 *     onChat(profile, pub)           a chat line; counts !<command> n|name
 *     tick(profileOf)                ends votes whose time is up (the minute tick)
 *     view(profile)                  { open, title, choices, endsAt, command, total }
 *   parseVote(text, command, games)  → index | null (pure)
 */
const PROGRESS_MS = 10_000;
const SAVE_MS = 10_000;

/** "!gamevote 2" → 1; "!gamevote hollow knight" → the matching game (whole name, then the start of one). */
export function parseVote(text, command, games) {
    const m = String(text || '').trim().match(/^!([a-z0-9]{1,20})\s+(.+)$/i);
    if (!m || m[1].toLowerCase() !== String(command || 'gamevote').toLowerCase()) return null;
    const arg = m[2].trim().toLowerCase();
    if (/^\d{1,2}$/.test(arg)) { const i = Number(arg) - 1; return i >= 0 && i < games.length ? i : null; }
    let i = games.findIndex((g) => g.toLowerCase() === arg);
    if (i < 0) {
        const starts = games.map((g, k) => (g.toLowerCase().startsWith(arg) ? k : -1)).filter((k) => k >= 0);
        i = starts.length === 1 ? starts[0] : -1;
    }
    return i >= 0 ? i : null;
}

export function createGameVotes({ store, raise = () => {}, say = async () => {}, now = () => Date.now(), logger = null } = {}) {
    const live = new Map();   // profileId -> state (loaded from settings on first use)
    const timers = new Map();
    const warn = (m, meta) => { try { logger?.warn?.(`[StreamBotGameVote] ${m}`, meta); } catch { /* ignore */ } };

    function stateOf(profile) {
        if (!live.has(profile.id)) {
            const v = profile?.settings?.gameVote;
            live.set(profile.id, v && typeof v === 'object' && v.open ? { ...v, votes: { ...(v.votes || {}) } } : null);
        }
        return live.get(profile.id);
    }
    const choices = (v) => v.games.map((title, i) => ({ title, votes: Object.values(v.votes).filter((x) => x === i).length }));
    const winnerOf = (v) => { const c = choices(v); const top = Math.max(...c.map((x) => x.votes)); return top > 0 ? c.filter((x) => x.votes === top).map((x) => x.title).join(' / ') : null; };
    function event(v, type, status = 'active') {
        return {
            platform: 'bot', type, channelId: null, user: null, amount: null, currency: null, message: v.title, raw: null, occurredAt: new Date(now()), dedupeKey: null, internal: true,
            metadata: { title: v.title, choices: choices(v), id: v.id, status, chat: true, gameVote: true, winner: status === 'completed' ? winnerOf(v) : null, platforms: ['twitch', 'kick', 'youtube'] },
        };
    }
    const emit = (pid, v, type, status) => { try { raise(pid, event(v, type, status)); } catch { /* best effort */ } };
    function save(profile, v, at = false) {
        const write = () => { timers.delete(profile.id); store.setSettingsKey(profile.id, 'gameVote', v).catch((err) => warn('save failed', { error: err?.message })); };
        if (at) { clearTimeout(timers.get(profile.id)); write(); return; }
        if (timers.has(profile.id)) return;
        const t = setTimeout(write, SAVE_MS);
        t.unref?.();
        timers.set(profile.id, t);
    }

    async function start(profile, value) {
        const cur = stateOf(profile);
        if (cur?.open) return { ok: false, error: 'A game vote is already open. End it first.' };
        const v = { open: true, id: `gamevote-${profile.id}-${now()}`, title: value.title, games: value.games, blacklist: value.blacklist, command: value.command,
            startedAt: new Date(now()).toISOString(), endsAt: new Date(now() + value.minutes * 60_000).toISOString(), votes: {}, lastProgress: 0 };
        live.set(profile.id, v);
        save(profile, v, true);
        emit(profile.id, v, 'poll.begin');
        const list = v.games.map((g, i) => `${i + 1} ${g}`).join(' | ');
        await say(profile, `${v.title} Vote with !${v.command} and a number or a name: ${list}`.slice(0, 480)).catch(() => {});
        return { ok: true, id: v.id };
    }

    async function end(profile, status = 'completed') {
        const v = stateOf(profile);
        if (!v?.open) return { ok: false, error: 'No game vote is open.' };
        v.open = false;
        v.endedAt = new Date(now()).toISOString();
        const winner = status === 'completed' ? winnerOf(v) : null;
        v.winner = winner;
        live.set(profile.id, null);
        save(profile, v, true);
        emit(profile.id, v, 'poll.end', status);
        if (status === 'completed') await say(profile, winner ? `The game vote is over: ${winner} wins.` : 'The game vote is over. Nobody voted.').catch(() => {});
        return { ok: true, winner, choices: choices(v) };
    }

    function onChat(profile, pub) {
        const v = stateOf(profile);
        if (!v?.open || pub?.type !== 'chat' || !pub.user?.id) return false;
        const i = parseVote(pub.message, v.command, v.games);
        if (i == null) return false;
        const k = `${pub.platform}:${pub.user.id}`;
        if (!(k in v.votes) && Object.keys(v.votes).length >= 20000) return false;
        v.votes[k] = i;
        if (now() - (v.lastProgress || 0) >= PROGRESS_MS) { v.lastProgress = now(); emit(profile.id, v, 'poll.progress'); }
        save(profile, v);
        return true;
    }

    async function tick(profileOf) {
        for (const [pid, v] of live) {
            if (!v?.open || Date.parse(v.endsAt) > now()) continue;
            const p = await profileOf(pid).catch(() => null);
            if (p) await end(p, 'completed');
        }
    }
    /** Votes that were open when CertiFried restarted come back (their state is in the settings). */
    function restore(profile) { stateOf(profile); }

    function view(profile) {
        const v = stateOf(profile);
        const last = profile?.settings?.gameVote;
        if (!v?.open) return { open: false, last: last && !last.open ? { title: last.title, winner: last.winner || null, endedAt: last.endedAt || null, choices: Array.isArray(last.games) ? choices({ ...last, votes: last.votes || {} }) : [] } : null };
        return { open: true, id: v.id, title: v.title, command: v.command, endsAt: v.endsAt, startedAt: v.startedAt, choices: choices(v), total: Object.keys(v.votes).length, blacklist: v.blacklist };
    }

    return { start, end, onChat, tick, restore, view, _live: live };
}

export default { createGameVotes, parseVote };
