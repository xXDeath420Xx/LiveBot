/**
 * Proxy members on stream: the stream bot's {front} and {front.names} variables (core/stream-bot/render.js
 * registerTemplateVars), so a chat command like !front, a timer or an alert can say who is fronting. The streamer's
 * system is the one on the Discord account that owns the stream bot profile. Empty when they have none; "nobody" when
 * nobody is set at the front. Read only when a template uses one of them.
 *
 *   frontVars({ ownerOf, fronters })   → { names, vars, values }
 *     ownerOf(profileId)  → Discord user id | null
 *     fronters(userId)    → members at the front (core/proxy/store.js getFronters)
 */
import { frontText, cleanName } from './logic.js';

export const FRONT_NAMES = Object.freeze(['front', 'front.names']);

export function frontVars({ ownerOf, fronters }) {
    return {
        names: FRONT_NAMES,
        vars: [
            { token: '{front}', description: 'Who is fronting in your plural system, with pronouns, such as Ash (they/them) & Rowan (CertiFried proxy members; empty if you have none)' },
            { token: '{front.names}', description: 'Who is fronting, names only, such as Ash & Rowan' },
        ],
        async values({ profileId, template }) {
            if (!/\{front(\.names)?\}/i.test(String(template || ''))) return {};
            const owner = await ownerOf(profileId).catch(() => null);
            if (!owner) return { front: '', 'front.names': '' };
            const list = await fronters(owner).catch(() => null);
            if (!list) return { front: '', 'front.names': '' };
            if (!list.length) return { front: 'nobody', 'front.names': 'nobody' };
            return { front: frontText(list), 'front.names': frontText(list.map((m) => ({ name: cleanName(m.display_name || m.name) }))) };
        },
    };
}

export default { FRONT_NAMES, frontVars };
