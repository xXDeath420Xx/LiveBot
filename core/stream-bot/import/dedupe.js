/*
 * One command per name across bots. A streamer who ran Nightbot, StreamElements and Moobot side by side has the same
 * !commands in several of them; the preview keeps one of each and lists the others as alternatives.
 *
 *   dedupeCommands(bundles, prefer) → { bundles, duplicates: [{ name, kept, others, same, why, othersSame }] }
 *   why: 'choice' (the streamer picked it) | 'newer' (newest updatedAt) | 'order' (no date decides; the earlier one in ORDER).
 *   othersSame: the others whose every command has the same steps as the kept one.
 *
 * Commands clash when they share any trigger (name or alias, case-insensitive) and come from different bots. Clashing
 * commands form a group; one wins: the source named in `prefer` (by any clashing trigger), otherwise the newest
 * `updatedAt` (a missing date loses to a present one), otherwise the earlier one in ORDER. The losers are removed and
 * listed in that bundle's `dropped`. The input is never changed.
 */
import { SOURCE_LABEL } from './mapper.js';

/** A list somebody typed is what they want, so it wins over a bot's old version of the same command. */
const ORDER = ['list', 'firebot', 'streamerbot', 'mixitup', 'nightbot', 'streamelements', 'moobot'];
const rank = (s) => { const i = ORDER.indexOf(s); return i < 0 ? ORDER.length : i; };
const label = (s) => SOURCE_LABEL[s] || s;
// The whole step list, text trimmed and keys sorted, so two commands are the same only when every step matches
// (a command whose first step is not a chat reply must not look the same as another one).
const norm = (v) => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, norm(v[k])]));
    return typeof v === 'string' ? v.trim() : v;
};
const replyOf = (c) => JSON.stringify(norm(c.actions || []));
const when = (c) => { const t = Date.parse(c.updatedAt ?? ''); return Number.isNaN(t) ? -Infinity : t; };
const keyOf = (t) => String(t).toLowerCase();

export function dedupeCommands(bundles, prefer = {}) {
    const items = [];
    bundles.forEach((b, bi) => (b.commands || []).forEach((c) => items.push({ bi, c, source: b.source })));

    const parent = items.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const byTrigger = new Map();
    items.forEach((it, i) => {
        for (const t of it.c.triggers || []) {
            const k = keyOf(t);
            for (const j of byTrigger.get(k) || []) if (items[j].source !== it.source) parent[find(i)] = find(j);
            if (!byTrigger.has(k)) byTrigger.set(k, []);
            byTrigger.get(k).push(i);
        }
    });

    const groups = new Map();
    items.forEach((_, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(i); });

    const losers = new Map(); // item index -> reason
    const duplicates = [];
    for (const idxs of groups.values()) {
        const members = idxs.map((i) => items[i]);
        if (new Set(members.map((m) => m.source)).size < 2) continue;
        const shared = [];
        for (const m of members) for (const t of m.c.triggers || []) {
            const k = keyOf(t);
            if (!shared.some((s) => keyOf(s) === k) && members.some((o) => o.source !== m.source && (o.c.triggers || []).some((x) => keyOf(x) === k))) shared.push(t);
        }
        let want = null;
        for (const t of shared) { const p = prefer[t] ?? prefer[keyOf(t)]; if (p && members.some((m) => m.source === p)) { want = p; break; } }
        const pool = want ? members.filter((m) => m.source === want) : members;
        const winner = [...pool].sort((a, b) => when(b.c) - when(a.c) || rank(a.source) - rank(b.source))[0];
        const others = [...new Set(members.filter((m) => m !== winner && m.source !== winner.source).map((m) => m.source))].sort((a, b) => rank(a) - rank(b));
        const same = members.every((m) => replyOf(m.c) === replyOf(winner.c));
        const keptSources = new Set([winner.source]);
        for (const m of members) {
            if (m === winner) continue;
            // a same-bot clash with the winner's bot (two entries of one bot) is not this step's business
            if (keptSources.has(m.source)) continue;
            losers.set(items.indexOf(m), replyOf(m.c) === replyOf(winner.c)
                ? `Same command as in ${label(winner.source)}; kept once.`
                : `Also in ${label(winner.source)} with a different reply; the ${label(winner.source)} version was kept.`);
        }
        const name = [...shared].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0))[0]; // independent of the winner, so a changed choice keeps the name
        const newest = members.filter((m) => m.source !== winner.source).every((m) => when(winner.c) > when(m.c));
        const why = want ? 'choice' : newest ? 'newer' : 'order';
        const othersSame = others.filter((s) => members.filter((m) => m.source === s).every((m) => replyOf(m.c) === replyOf(winner.c)));
        duplicates.push({ name, kept: winner.source, others, same, why, othersSame });
    }

    const out = bundles.map((b, bi) => {
        const drop = new Map();
        items.forEach((it, i) => { if (it.bi === bi && losers.has(i)) drop.set(it.c, losers.get(i)); });
        if (!drop.size) return { ...b, commands: [...(b.commands || [])], dropped: [...(b.dropped || [])] };
        const gone = new Set([...drop.keys()].map((c) => `count:${c.sourceId}`));
        return {
            ...b,
            commands: b.commands.filter((c) => !drop.has(c)),
            counters: (b.counters || []).filter((k) => !gone.has(k.sourceId)),
            dropped: [...(b.dropped || []), ...[...drop].map(([c, reason]) => ({ category: 'commands', name: c.name, reason }))],
        };
    });
    return { bundles: out, duplicates };
}

export default { dedupeCommands };
