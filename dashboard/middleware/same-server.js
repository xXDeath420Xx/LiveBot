/*
 * A request for one server may only name that server's own channels and roles (29 December 2026).
 *
 * Every page lists only its own server's channels, but several save routes stored whatever id they were sent, and the bot then
 * posted there: somebody who runs one server could have had it write in another. Checking here covers every route under
 * /manage/:guildId and /api/guilds/:guildId, those written later included, for reading as much as for saving: the address, the
 * query and the body are looked at, and an id that is a channel or role of a different server one of our bots is in is refused.
 *
 * An id nobody knows (a deleted channel, a member, a message) passes: the route's own checks deal with it. Bodies with files
 * are read later, by the route: call foreignId() there when it takes a channel.
 *
 * Nothing is looked up for somebody who is not signed in, or the answer would tell a stranger which numbers are channels of ours: these
 * routes send them to the sign-in, and the few public ones take no channel or role (tests/every-server-route.test.js asks them all).
 *
 * A request that holds more than can be looked through is refused, not let through: else the id would only have to stand
 * behind enough others. It is the second lock: the routes and posters look a channel up in their own server
 * (utils/guild-channel.js) as well.
 */
import logger from '../../utils/logger.js';

const ID = /^\d{17,20}$/;
const MAX_VALUES = 20_000;   // values and ids; no page sends nearly as many
const MAX_DEPTH = 20;

/** Every value in `x` that is an id, or a comma-separated list of ids, and every field named by one. Text that merely mentions one is not looked at. */
function idsIn(x, out = new Set(), state = { left: MAX_VALUES }, depth = 0) {
    const count = () => { if (--state.left < 0 || depth > MAX_DEPTH) throw new Error('more than can be looked through'); };
    if (x == null) return out;
    count();
    if (typeof x === 'string' || typeof x === 'number') {
        const s = String(x).trim();
        if (ID.test(s)) out.add(s);
        else if (/^\d+[\s,;][\d\s,;]*$/.test(s)) for (const p of s.split(/[\s,;]+/)) { count(); if (ID.test(p)) out.add(p); }
    } else if (Array.isArray(x)) for (const v of x) idsIn(v, out, state, depth + 1);
    else if (typeof x === 'object') for (const [name, v] of Object.entries(x)) { if (ID.test(name)) out.add(name); idsIn(v, out, state, depth + 1); }
    return out;
}

/**
 * The first id that is a channel or role of another server. Throws when `values` holds more than can be looked through.
 * @returns {{ id: string, kind: 'channel'|'role', guildId: string } | null}
 */
export function foreignId(values, guildId, botManager = global.botManager) {
    const ids = idsIn(values); ids.delete(String(guildId));
    if (!ids.size) return null;
    const clients = botManager?.allClientValues?.() ?? [...(botManager?.clients?.values?.() || [])];   // those of other processes too
    const guilds = clients.flatMap((c) => [...(c.guilds?.cache?.values?.() || [])]);
    const own = guilds.filter((g) => g.id === guildId);
    for (const id of ids) {
        if (own.some((g) => g.channels?.cache?.has(id) || g.roles?.cache?.has(id))) continue;
        for (const c of clients) {
            const at = c.channels?.cache?.get(id)?.guildId;
            if (at === guildId) break;
            if (at) return { id, kind: 'channel', guildId: at };
        }
        // A server's @everyone role has the server's own id, and naming a server is not naming a role.
        const g = guilds.find((x) => x.id !== guildId && x.id !== id && x.roles?.cache?.has(id));
        if (g) return { id, kind: 'role', guildId: g.id };
    }
    return null;
}

export function sameServer({ getBotManager = () => global.botManager } = {}) {
    return function sameServerOnly(req, res, next) {
        const guildId = req.params.guildId;
        if (!req.user || !ID.test(String(guildId))) return next();
        const about = { guildId, path: req.path, method: req.method, by: req.user?.id };
        let error = null;
        try {
            const hit = foreignId([String(req.path || '').split('/'), req.query, req.body], guildId, getBotManager());
            if (!hit) return next();
            logger.warn(`[SameServer] refused a request that names another server's ${hit.kind}`, { ...about, other: hit.guildId, id: hit.id });
            error = `That ${hit.kind} is not in this server.`;   // whose it is stands in the log only
        } catch (e) {
            logger.warn(`[SameServer] refused a request it could not check: ${e.message}`, about);
            error = 'This is too much for one request. Please send it in smaller parts.';
        }
        return req.baseUrl.startsWith('/api/') || req.accepts(['html', 'json']) === 'json' ? res.status(400).json({ error }) : res.status(400).type('text/plain').send(error);
    };
}

export default { sameServer, foreignId };
