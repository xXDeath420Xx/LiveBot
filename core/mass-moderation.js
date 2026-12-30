/**
 * Banning many people at once: the Mass actions page, a raid (core/raid-detection-manager.js) and a restored ban list
 * (core/backup-restore.js).
 *
 * Discord bans up to 200 people in one request when the bot has Ban Members and Manage Server
 * (https://docs.discord.com/developers/resources/guild, Bulk Guild Ban, read 29 December 2026). Without Manage Server they
 * are banned one at a time, as before; Discord slows that down after a few dozen.
 */
import { PermissionFlagsBits as P } from 'discord.js';
import logger from '../utils/logger.js';
import { isProtectedFromBanCommands } from '../utils/owner-protection.js';

/** The most people in one request (Discord's limit). */
export const BULK_MAX = 200;

const idOf = (who) => String(who?.id ?? who);

/**
 * Ban these people. Who is protected is the caller's business: take them out first.
 * @param {import('discord.js').Guild} guild
 * @param {Array<string|import('discord.js').GuildMember>} people  members, or the ids of people who are not in the server
 * @param {{ reason: string, deleteMessageSeconds?: number, onBanned?: (id: string) => any, one?: (who: any) => Promise<any> }} opts
 *        reason: in the audit log and on the ban, the same for all of them. onBanned: after each ban (the caller writes the
 *        case there). one: how to ban a single person, when that needs more than the plain request
 * @returns {Promise<{ banned: string[], failed: Array<{ id: string, error: Error }> }>}
 */
export async function banMany(guild, people, { reason, deleteMessageSeconds = 0, onBanned = null, one = null } = {}) {
    const options = { reason, deleteMessageSeconds };
    const single = one ?? ((who) => (who.ban ? who.ban(options) : guild.bans.create(who, options)));
    const may = guild.members?.me?.permissions;
    const together = !!(may?.has?.(P.BanMembers) && may.has(P.ManageGuild) && guild.bans?.bulkCreate);
    const everybody = [...new Map(people.map((who) => [idOf(who), who])).values()];
    const out = { banned: [], failed: [] };
    const done = async (id) => {
        out.banned.push(id);
        try { await onBanned?.(id); } catch (err) { logger.error(`[MassBan] ${id} was banned in ${guild.id}, but not recorded: ${err.message}`); }
    };
    for (let i = 0; i < everybody.length; i += BULK_MAX) {
        let left = everybody.slice(i, i + BULK_MAX);
        if (together && left.length > 1) {
            // Refused as a whole when nobody in it could be banned. Who is left over is tried alone: that says why, and somebody
            // who was banned already counts as banned, as before.
            const { bannedUsers = [] } = await guild.bans.bulkCreate(left.map(idOf), options).catch((err) => {
                logger.warn(`[MassBan] one request for ${left.length} in ${guild.id} did not work, going one by one: ${err.message}`);
                return {};
            });
            const gone = new Set(bannedUsers.map(String));
            left = left.filter((who) => !gone.has(idOf(who)));
            for (const id of gone) await done(id);
        }
        for (const who of left) {
            try { await single(who); } catch (error) { out.failed.push({ id: idOf(who), error }); continue; }
            await done(idOf(who));
        }
    }
    return out;
}

/**
 * Ban people who are not in the server, by id: the page says "Members who have already left can be banned too", and a ban
 * stops them from coming back. Skips the bot owner's protected account.
 * @param {import('discord.js').Guild} guild
 * @param {string[]} ids  user IDs not found as members
 * @param {{ reason: string, deleteMessageSeconds?: number, isProtected?: (id: string) => boolean,
 *           onBanned?: (id: string) => any }} opts   onBanned: called after each ban (the page writes the case there)
 * @returns {Promise<{ banned: number, failed: number, skipped: number }>}
 */
export async function banAbsentIds(guild, ids, { reason, deleteMessageSeconds = 0, isProtected = isProtectedFromBanCommands, onBanned = null } = {}) {
    const list = (ids || []).map(String);
    const allowed = list.filter((id) => /^\d{17,20}$/.test(id) && !isProtected(id));
    const { banned, failed } = await banMany(guild, allowed, { reason, deleteMessageSeconds, onBanned });
    return { banned: banned.length, failed: failed.length, skipped: list.length - allowed.length };
}

export default { banMany, banAbsentIds, BULK_MAX };
