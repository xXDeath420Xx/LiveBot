/**
 * Kick and Ban under an alert of the bot (self-bot detection, a raid). A person decides there, so what counts is what that person may
 * do in Discord and whom the server has marked, read at the press:
 *
 *   const actor = await actorIn(guild, userId, { member });     core/staff-rights.js
 *   refuseAction(actor, 'ban')                                  the right itself
 *   await whyNotRemove(actor, 'ban', member)                    null, or { kind, text } for this one person
 *
 * An alert can name many people: whoever may not be touched is left out one by one, and leftOutText says how many and why.
 */
import { isProtectedFromBanCommands } from '../utils/owner-protection.js';
import { whyCannot } from './manual-action.js';
import { protectedRoleFor } from './moderation-manager.js';
import { isExempt } from './protection-exempt.js';

const DONE = Object.freeze({ kick: 'kicked', ban: 'banned' });
const LEFT_OUT = Object.freeze({
    rank: 'with your rank or a higher one', kept: 'protected here', bot: 'above the bot', gone: 'not in the server any more', failed: 'refused by Discord',
});

/**
 * Why this person may not remove that member from an alert, or null. The right itself (Kick Members, Ban Members) is asked once, before.
 * @param {object} actor   from actorIn
 * @param {'kick'|'ban'} action
 * @param {import('discord.js').GuildMember | { id: string, guild: object }} target  without roles: somebody who has left (a ban still counts)
 * @returns {Promise<{ kind: 'rank'|'kept'|'bot', text: string } | null>}
 */
export async function whyNotRemove(actor, action, target) {
    const { guild } = actor;
    const here = !!target.roles;
    const kept = (why) => ({ kind: 'kept', text: `${why}, so they cannot be ${DONE[action]} from an alert.` });
    if (target.id === guild.ownerId) return kept('They own this server');
    if (isProtectedFromBanCommands(target.id)) return kept('They belong to the team behind this bot');
    // The rank counts for administrators too, as it does in Discord; only the owner stands above everybody.
    if (here && actor.id !== guild.ownerId && (target.roles.highest?.position ?? 0) >= actor.top) {
        return { kind: 'rank', text: `They have the same rank as you or a higher one, so you cannot ${action} them.` };
    }
    const role = await protectedRoleFor(guild, target);
    if (role) return kept(`They have the protected role "${role.name}" (Moderation page)`);
    const exempt = await isExempt(target);
    if (exempt.exempt) return kept(`They are exempt from the protections here (${exempt.text})`);
    const cannot = whyCannot(guild, action, { member: here ? target : null });
    return cannot && (here || cannot.cause === 'missing_permission') ? { kind: 'bot', text: cannot.text } : null;
}

/** { rank: 2, gone: 1 } -> ' Left out: 2 with your rank or a higher one, 1 not in the server any more.' ('' when nobody was) */
export function leftOutText(counts) {
    const parts = Object.entries(LEFT_OUT).filter(([kind]) => counts[kind] > 0).map(([kind, why]) => `${counts[kind]} ${why}`);
    return parts.length ? ` Left out: ${parts.join(', ')}.` : '';
}

export default { whyNotRemove, leftOutText };
