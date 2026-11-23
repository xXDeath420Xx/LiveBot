/*
 * Stream bot wave 3: the More games chat commands as ordinary automations (chat trigger → "More games: run a command" or
 * "Currency: run its command"), added switched off like the Community ones (core/stream-bot/community/seed.js).
 *
 *   extraDrafts(settings) → drafts        !bid, !auction, !bingo, !votekick, and !<word> for each extra currency
 *   seedExtraCommands(store, profileId, settings) → { created, ids, existing }   never makes one twice (matched by name)
 * Twitch and Kick only (YouTube viewers take no part in games and currencies).
 */
const MAX_AUTOMATIONS = 200;
const PLATFORMS = ['twitch', 'kick'];
const cmd = (text) => ({ platforms: PLATFORMS, match: { mode: 'command', text, caseSensitive: false } });
const cool = (scope, seconds) => ({ type: 'cooldown', scope, seconds });

export function extraDrafts(settings = {}) {
    const one = (word, command, conditions = []) => ({
        name: `More games: ${word}`, enabled: false, trigger_type: 'chat', trigger_config: cmd(word), conditions, actions: [{ type: 'extras.command', command, reply: 'yes' }],
    });
    const list = [
        one('!bid', 'bid', [cool('user', 3)]),
        one('!auction', 'auction', [cool('user', 5)]),
        one('!bingo', 'bingo', [cool('user', 5)]),
        one('!votekick', 'votekick', [cool('user', 20)]),
    ];
    for (const c of settings.currencies || []) {
        list.push({ name: `Currency: !${c.key}`, enabled: false, trigger_type: 'chat', trigger_config: cmd(`!${c.key}`), conditions: [cool('user', 5)],
            actions: [{ type: 'currency.command', currency: c.key, reply: 'yes' }] });
    }
    return list;
}

export async function seedExtraCommands(store, profileId, settings) {
    const list = extraDrafts(settings);
    const existing = new Set((await store.listAutomations(profileId)).map((a) => a.name));
    let count = existing.size;
    const ids = [];
    for (const d of list) {
        if (existing.has(d.name)) continue;
        if (count >= MAX_AUTOMATIONS) break;
        ids.push(await store.createAutomation(profileId, d));
        count++;
    }
    return { created: ids.length, ids, existing: list.length - ids.length };
}

export default { extraDrafts, seedExtraCommands };
