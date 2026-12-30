/*
 * Staff roles, and people who come back after they were removed (29 December 2026).
 *
 * Two things give somebody who rejoins the roles they had: sticky roles (core/sticky-roles-manager.js) and a restored backup
 * (core/backup-restore.js giveRolesBack). Discord takes every role away with a kick or a ban, and staff rely on that when they remove
 * a moderator. So whoever was kicked or banned gets their other roles back, but no role with staff rights: somebody gives those by hand.
 *
 *   const { held, why } = await staffRolesHeldBack(guild, userId, roles, since)
 *       held: the ids of `roles` that stay back; why: the reason, for the log; since: ms, removals before that do not count
 *
 * It asks Discord's audit log, and only when a role like that is about to be given back, which is rare. A removal counts while the one
 * who did it could still do it (or is a bot): moderators whom somebody kicked on the way to wrecking the server did nothing wrong.
 * When the audit log cannot be read, or does not reach back to `since` (Discord keeps it for 45 days), those roles stay back as well.
 */
import { AuditLogEvent, PermissionFlagsBits as P } from 'discord.js';
import logger from '../utils/logger.js';
import { dangerousIn } from './anti-nuke-logic.js';

const REMOVALS = [[AuditLogEvent.MemberKick, P.KickMembers, 'kicked'], [AuditLogEvent.MemberBanAdd, P.BanMembers, 'banned']];
const PAGE = 100, PAGES = 5, LOG_DAYS = 45;
const NOT_A_MEMBER = new Set([10007, 10013]);   // Discord: unknown member, unknown user

async function couldStillDoIt(guild, entry, right) {
    if (!entry.executorId || entry.executorId === guild.ownerId || entry.executor?.bot) return true;
    const member = await guild.members.fetch(entry.executorId).catch((err) => { if (NOT_A_MEMBER.has(err?.code)) return null; throw err; });
    return !!member?.permissions?.has(right);
}

/** 'kicked', 'banned' or null. Throws when that cannot be found out. */
async function removal(guild, userId, since) {
    for (const [type, right, how] of REMOVALS) {
        for (let page = 1, before; ; page++) {
            const log = await guild.fetchAuditLogs({ type, limit: PAGE, ...(before ? { before } : {}) });
            const entries = [...log.entries.values()];   // newest first
            const mine = entries.find((e) => e.targetId === userId && e.createdTimestamp >= since);
            if (mine && await couldStillDoIt(guild, mine, right)) return how;
            if (mine || entries.length < PAGE || entries.at(-1).createdTimestamp < since) break;
            if (page === PAGES) throw new Error(`more than ${PAGE * PAGES} removals to look through`);
            before = entries.at(-1).id;
        }
    }
    return null;
}

export async function staffRolesHeldBack(guild, userId, roles, since = 0) {
    const strong = roles.filter((role) => dangerousIn(role?.permissions?.bitfield).length).map((role) => role.id);
    if (!strong.length) return { held: [], why: '' };
    if (since < Date.now() - LOG_DAYS * 86_400_000) {
        return { held: strong, why: `it is longer ago than the ${LOG_DAYS} days Discord keeps its audit log, so it is not known whether they were kicked` };
    }
    try {
        const how = await removal(guild, String(userId), since);
        return how ? { held: strong, why: `they were ${how}` } : { held: [], why: '' };
    } catch (err) {
        logger.warn(`[BackAfterRemoval] ${guild.id}: the audit log could not be read, so staff roles stay back: ${err.message}`);
        return { held: strong, why: 'the audit log could not be read, so it is not known whether they were kicked' };
    }
}

export default { staffRolesHeldBack };
