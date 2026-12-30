/*
 * Everybody in a server, for code that needs the whole list (29 December 2026).
 *
 * The bots keep at most MEMBERS_IN_MEMORY members of a server (core/bot-manager.js createClient). In a larger server
 * guild.members.cache and role.members are therefore a sample, also right after guild.members.fetch(): the fetch puts
 * everyone in memory and the limit drops them again. Only the list the fetch RETURNS is complete. The weekly backups of
 * two servers held 200 of 319 and 200 of 256 members that way.
 *
 *   const { members, complete } = await everyone(guild);     // collection of GuildMember by id
 *   holdersOf(members, roleId)                               // the ones with a role
 *
 * `complete` is false when Discord did not send the list (no Server Members intent, a timeout); `members` is then
 * what is in memory. Never delete, kick or call something unused on an incomplete list.
 *
 * Discord limits how often a server's list may be asked for, so callers at the same moment share one fetch, and
 * `freshMs` accepts a list fetched that recently.
 */
import logger from '../utils/logger.js';

/** The most members, and online statuses, a bot keeps of one server. */
export const MEMBERS_IN_MEMORY = 200;

const KEEP_MS = 10 * 60_000;
const inflight = new WeakMap();   // guild -> promise
const kept = new WeakMap();       // guild -> { at, members, timer }

function remember(guild, members) {
    clearTimeout(kept.get(guild)?.timer);
    const timer = setTimeout(() => kept.delete(guild), KEEP_MS);
    timer.unref?.();
    kept.set(guild, { at: Date.now(), members, timer });
}

/**
 * @param {import('discord.js').Guild} guild
 * @param {{ timeMs?: number, freshMs?: number }} [opts]  how long to wait for Discord; how old a reused list may be
 * @returns {Promise<{ members: Map<string, import('discord.js').GuildMember>, complete: boolean }>}
 */
export async function everyone(guild, { timeMs = 120_000, freshMs = 0 } = {}) {
    const total = Number(guild.memberCount) || 0;
    if (total && guild.members.cache.size >= total) return { members: guild.members.cache, complete: true };
    const last = kept.get(guild);
    if (last && freshMs && Date.now() - last.at < freshMs) return { members: last.members, complete: true };
    if (!inflight.has(guild)) {
        inflight.set(guild, (async () => {
            try {
                const members = await guild.members.fetch({ time: timeMs });
                if (typeof members?.values !== 'function') return { members: guild.members.cache, complete: false };
                remember(guild, members);
                return { members, complete: true };
            } catch (err) {
                logger.warn(`[Members] The full member list of ${guild.id} did not arrive: ${err.message}`);
                return { members: guild.members.cache, complete: false };
            }
        })().finally(() => inflight.delete(guild)));
    }
    return inflight.get(guild);
}

/** The members of `members` that have a role. */
export const holdersOf = (members, roleId) => [...members.values()].filter((m) => m.roles.cache.has(roleId));
