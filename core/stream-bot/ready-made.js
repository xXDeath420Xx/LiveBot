/*
 * Stream bot: the ready-made chat commands of a feature (quotes, games, store, media share, text to speech, song requests, points, points
 * games, currencies) are ordinary automations. This is the one place that says which of a streamer's automations is which of them: it
 * goes by what the automation does (its step and that step's command), so it is still found after it got another name, another word,
 * another cooldown or more steps, and "Add the chat commands" never makes a second one.
 *
 *   findMade(draft, automations)           → the automation, or null
 *   madeList(drafts, automations)          → [{ name, command, id, enabled }] for the pages: its own name and the word it listens to now;
 *                                            the draft's while it is not added (id null)
 *   addMissing(store, profileId, drafts)   → { created, ids, existing }
 *   listensTo(automation)                  → '!slots', '!points, !coins' …
 *
 * Tested in tests/stream-bot-ready-made.test.js.
 */
import { childLists, LIMITS } from './actions.js';

/** What a step runs, as one word: 'games.command:slots', 'currency.command:gems'. '' for a step that is not such a command. */
const commandOf = (s) => (/\.command$/.test(String(s?.type || '')) ? `${s.type}:${s.command || s.currency || ''}` : '');
function commandsIn(list, out = new Set()) {
    for (const s of list || []) {
        if (commandOf(s)) out.add(commandOf(s));
        for (const inner of childLists(s)) commandsIn(inner, out);
    }
    return out;
}

/** The draft's own name wins among several, then one that is on. A draft without a command step (announcing songs, !tts) goes by name. */
export function findMade(draft, automations) {
    const want = commandOf(draft.actions?.[0]);
    const byName = automations.find((a) => a.name === draft.name) || null;
    if (!want) return byName;
    const hits = automations.filter((a) => a.trigger_type === draft.trigger_type && commandsIn(a.actions).has(want));
    return hits.find((a) => a.name === draft.name) || hits.find((a) => a.enabled) || hits[0] || byName;
}

export function listensTo(a) {
    const m = a?.trigger_type === 'chat' ? a.trigger_config?.match : null;
    const t = String(m?.text || '').trim();
    if (m?.mode !== 'regex') return t;
    // The two shapes our own seeds and the importer write for a command with several names.
    const r = t.match(/^\^(!?)\(\?:(.+)\)\(\?:\\s\|\$\)$/);
    return r ? r[2].split('|').map((w) => r[1] + w.replace(/\\(.)/g, '$1')).join(', ') : t;
}

export function madeList(drafts, automations) {
    return drafts.map((d) => {
        const a = findMade(d, automations);
        return { name: a?.name || d.name, command: listensTo(a) || listensTo(d), id: a?.id || null, enabled: !!a?.enabled };
    });
}

export async function addMissing(store, profileId, drafts) {
    const have = await store.listAutomations(profileId);
    const ids = [];
    for (const d of drafts) {
        if (findMade(d, have)) continue;
        if (have.length + ids.length >= LIMITS.automations) break;
        ids.push(await store.createAutomation(profileId, structuredClone(d)));
    }
    return { created: ids.length, ids, existing: drafts.length - ids.length };
}

export default { findMade, madeList, addMissing, listensTo };
