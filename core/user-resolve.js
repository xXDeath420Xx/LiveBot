/**
 * Who a list of ids is, for a page that only has the ids.
 *
 * Lookup order: the member cache; ONE batched gateway member request (for 100) for the ids missing from it; the client's user cache
 * (core/user-display.js); then, for ids still nameless (people who left), a Discord user lookup through core/user-lookup.js
 * (the guild's own bot client's REST, cached ~24 h, globally rate-capped). No page waits for Discord longer than the two
 * limits: ids that are still being looked up come back in `pending`, and dashboard/public/js/cf-user.js asks for them again.
 *
 * Never ask Discord for one id after the other: that queues behind its rate limit, and an id that is a channel or a role
 * costs two refused requests (the Action log took 40 seconds for 50 rows that way). tests/one-by-one-lookups.test.js looks for it.
 */
import logger from '../utils/logger.js';
import { isSnowflake, resolveMany, userBits } from './user-display.js';
import { userLookup, applyLookups, isNamed, LOOKUP_DEFAULTS } from './user-lookup.js';
import { channelTag } from './hidden-channels.js';
import { describeLog, peopleIn } from './audit-words.js';

/**
 * The members among these ids: those in memory, and the others in requests for 100 at a time. What a request brings is kept
 * here, because the member cache holds only some of a big server.
 * @returns {Promise<{ members: Map<string, object>, complete: boolean }>}  complete: false when Discord did not answer in time,
 *          so somebody who is missing may be in the server all the same
 */
export async function membersOf(guild, ids, { fetchMs = 3000 } = {}) {
    const members = new Map(), missing = [];
    for (const id of new Set([...ids].map(String))) {
        const known = guild.members.cache.get(id);
        if (known) members.set(id, known); else if (isSnowflake(id)) missing.push(id);
    }
    let complete = true;
    for (let i = 0; i < missing.length; i += 100) {
        const part = missing.slice(i, i + 100);
        // Ids that are not members are simply absent from the answer. A server on another process (core/bot-bridge) takes no `time`.
        const asked = (async () => guild.members.fetch({ user: part, time: fetchMs }))().catch((err) => {
            logger.debug(`[UserResolve] member fetch for ${part.length} id(s) in ${guild.id}: ${err.code || err.message}`);
            return null;
        });
        let timer;
        const late = new Promise((done) => { timer = setTimeout(done, fetchMs + 200, null); });
        const got = await Promise.race([asked, late]);
        clearTimeout(timer);
        if (got === null) complete = false;
        for (const id of part) { const m = got?.get?.(id) ?? guild.members.cache.get(id); if (m) members.set(id, m); }
    }
    return { members, complete };
}

/**
 * @param {object|null} guild  a discord.js Guild
 * @param {object|null} client  the server's own bot, for people who left
 * @param {string[]} ids  any number
 * @returns {Promise<{ users: Record<string, object>, members: Map<string, object>, pending: string[], retryAfterMs: number }>}
 *          users: core/user-display.js bits by id, with `left: true` for somebody the member request confirmed is not in the server
 */
export async function resolvePeople(guild, client, ids, { fetchMs = 3000, waitMs = 1200, lookup = userLookup } = {}) {
    const bot = guild?.client || client || null;
    // Not complete: "no such member" then proves nothing, and nobody is said to have left.
    const { members, complete } = guild ? await membersOf(guild, ids, { fetchMs }) : { members: new Map(), complete: false };
    const users = resolveMany({ members: { cache: members }, client: bot }, ids);
    const nameless = Object.keys(users).filter((id) => !isNamed(users[id]));
    let found = {};
    let pending = [];
    let retryAfterMs = 0;
    if (nameless.length) {
        try {
            ({ found, pending, retryAfterMs } = await lookup.request(bot, nameless, { max: LOOKUP_DEFAULTS.perRequest, waitMs }));
        } catch (err) {
            logger.debug(`[UserResolve] user lookup in ${guild?.id}: ${err.message}`);
        }
    }
    applyLookups(users, found, { membersKnown: complete });
    return { users, members, pending, retryAfterMs };
}

/**
 * Who owns these servers. Each may be served by another bot, so its own caches come first and one lookup does the rest.
 * @param {object[]} guilds  discord.js Guilds
 * @returns {Promise<Record<string, object>>}  core/user-display.js bits by server id
 */
export async function ownersOf(guilds, client, options) {
    const owners = Object.fromEntries(guilds.filter((g) => g.ownerId).map((g) => [g.id, userBits(g, g.ownerId)]));
    const { users } = await resolvePeople(null, client, Object.values(owners).filter((o) => !isNamed(o)).map((o) => o.id), options);
    for (const [id, o] of Object.entries(owners)) if (!isNamed(o) && users[o.id]) owners[id] = users[o.id];
    return owners;
}

/** The name of a resolved person: server nickname, else username; null when nobody could name them. */
export const nameOf = (bits) => bits?.displayName || bits?.username || null;

/**
 * What to call people in a reply: (id) => name, "Unknown User" when nobody knows them. A reply cannot ask again later, so it waits
 * longer than a page for people who left.
 */
export async function namesFor(guild, client, ids) {
    const { users } = await resolvePeople(guild, client, ids, { waitMs: 3000 });
    return (id) => nameOf(users[String(id)]) || 'Unknown User';
}

/** What something in the server is called that is not a person: "#general", "@Moderator", ":wave:"; null when it is not there (any more). */
export function nameOfThing(guild, id) {
    const key = String(id ?? '');
    const channel = guild?.channels?.cache?.get?.(key);
    if (channel) return channelTag(channel);
    const role = guild?.roles?.cache?.get?.(key);
    if (role) return role.name.startsWith('@') ? role.name : `@${role.name}`;
    const emoji = guild?.emojis?.cache?.get?.(key);
    if (emoji) return `:${emoji.name}:`;
    return key && key === String(guild?.id) ? guild.name : null;
}

// ── the bot's log (audit_logs) ─────────────────────────────────────────────────────────────────

/** Event types whose target is a channel, a role, an emoji ..., so nobody has to be asked who it is. */
const ABOUT_A_THING = /^(?:CHANNEL_|THREAD_|ROLE_|EMOJI_|STICKER_|SOUNDBOARD_|INVITE_|WEBHOOK|INTEGRATION|AUTOMOD_RULE|STAGE_|GUILD_UPDATE|SCHEDULED_EVENT_(?!USER)|MESSAGE_BULK|REACTION_|VOICE_CHANNEL_)/;

/**
 * Log rows with names: user, target and moderator as core/user-display.js bits (target only when it is a person), and
 * userName, targetName, moderatorName as text (targetName also for a channel, a role, an emoji). For the page also
 * `people` ({ who, whom, for } as bits) and `words` (core/audit-words.js describeLog).
 * @param {object[]} logs  rows of audit_logs
 */
export async function withNames(guild, client, logs, options = {}) {
    const people = new Set();
    for (const log of logs) {
        for (const id of [log.user_id, log.moderator_id, ...Object.values(peopleIn(log))]) if (isSnowflake(id)) people.add(String(id));
        if (isSnowflake(log.target_id) && !nameOfThing(guild, log.target_id) && !ABOUT_A_THING.test(log.event_type || '')) people.add(String(log.target_id));
    }
    const { users } = await resolvePeople(guild, client, [...people], options);
    const who = (id) => (id ? users[String(id)] || userBits(guild, id) : null);
    return logs.map((log) => {
        const thing = log.target_id ? nameOfThing(guild, log.target_id) : null;
        const [user, moderator, target] = [who(log.user_id), who(log.moderator_id), thing ? null : who(log.target_id)];
        const ids = peopleIn(log);
        const words = describeLog(log, {
            who: nameOf(who(ids.who)), whom: nameOf(who(ids.whom)), for: nameOf(who(ids.forId)), inviter: nameOf(who(ids.inviter)),
            thing, channel: log.channel_id ? nameOfThing(guild, log.channel_id) : null,
        });
        return {
            ...log, user, moderator, target: nameOf(target) ? target : null, userName: nameOf(user), moderatorName: nameOf(moderator), targetName: thing || nameOf(target),
            people: { who: who(ids.who), whom: who(ids.whom), for: who(ids.forId) }, words,
        };
    });
}
