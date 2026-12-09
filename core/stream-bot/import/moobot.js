/*
 * Stream bot import: Moobot public command list. The list Moobot shows on a channel's public commands page
 * (GET https://api.moo.bot/1/channel/public/commands/list?channel=<twitch user id>) needs no sign-in.
 *
 *   isMoobot(obj)      { list: [{ type, identifier, response }] }
 *   parseMoobot(obj)   → bundle (source 'moobot', format 'public-json')
 *
 * Custom commands become commands for everyone with no cooldown (the public list carries neither). Built-in commands have no
 * reply text of their own, so they are listed as dropped with a pointer to CertiFried's own version.
 */
import { translateMoobot } from './variables.js';
import { emptyBundle, commandEntry, bang, str, list } from './bot-common.js';

const isEntry = (c) => c && typeof c === 'object' && typeof c.identifier === 'string' && typeof c.type === 'string' && 'response' in c;

export function isMoobot(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    return list(obj.list).some(isEntry);
}

export function parseMoobot(obj) {
    const bundle = emptyBundle('moobot', 'public-json');
    for (const c of list(obj?.list)) {
        if (!isEntry(c)) continue;
        if (String(c.type).toLowerCase() === 'builtin') {
            const trig = bang(c.identifier) || str(c.identifier, 60);
            bundle.dropped.push({
                category: 'commands', name: trig,
                reason: `Moobot's built-in ${trig}: turn on CertiFried's own version on your channel's Commands page if there is one`,
            });
            continue;
        }
        const e = commandEntry({
            sourceId: `moobot:${c.identifier}`, name: c.identifier, reply: c.response, enabled: true, roles: [],
            notes: ["Moobot's public list has no cooldown or permissions; check them after import"], translate: translateMoobot,
        });
        if (!e) { bundle.dropped.push({ category: 'commands', name: str(c.identifier, 100), reason: 'Its name has a space or is empty, so it cannot be a chat command' }); continue; }
        bundle.commands.push(e.entry);
        bundle.counters.push(...e.counters);
    }
    return bundle;
}

export default { isMoobot, parseMoobot };
