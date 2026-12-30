/*
 * Roles on a reward list: what members can buy or earn from the bot (29 December 2026).
 *
 *   the coin shop, loyalty rewards, level rewards, stat roles, Ko-fi tiers, community goals, the word game leader, the birthday role
 *   and every other role the bot gives by itself: a reaction role panel, a role command, the role for new members, for verified
 *   members, for guests, for streamers who are live, for flagged members, and the role that replaces a channel's list of members
 *
 * The bot hands such a role to everybody who earns it, the person who put it on the list included. So a list only takes a role
 * that person could give by hand in Discord and that has no power they do not have themselves (core/staff-rights.js refuseRole).
 * What is on a list already stays there and keeps working: only a new or changed entry is checked.
 *
 *   await refuseReward(guild, userId, roleId)   null, or the sentence that says why this person cannot put it on a list
 *   cannotGive(role)                            null, or why the bot cannot hand it out now
 *   powerWarning(role)                          '', or what everybody who gets it can do: for the answer where it is set up
 *   keptOutProblem(role, 'quarantine')          null, or why the bot does not put a member it keeps out into this role: asked each time it
 *                                               would be given, so a permission the role got later counts too
 *   await refuseNewRewards(guild, userId, wanted, saved)   the same for saving a whole setting: only what is new in its place is asked
 *                                               about (core/given-roles.js has the settings)
 *
 * { noStaff: true } on either: never a role with Administrator or Manage Server, whoever set it. For the lists where members help
 * themselves (the two shops) or many get the role at once (community goals, new and verified members).
 * { keptOut: true }: a role for members who are kept out (quarantined, muted, flagged), so never one with any staff permission.
 */
import { PermissionFlagsBits as P } from 'discord.js';
import { dangerousIn } from './anti-nuke-logic.js';
import { actorIn, refuseRole, spaced } from './staff-rights.js';

/** Why the bot cannot hand this role out now, or null. */
export function cannotGive(role, { noStaff = false, keptOut = false } = {}) {
    if (!role) return 'That role no longer exists in this server.';
    if (keptOut && powersOf(role).length) return `"${role.name}" comes with ${powersOf(role).join(', ')}. The bot does not give that to a member it keeps out. Choose a role without staff permissions.`;
    if (noStaff && (role.permissions?.has(P.Administrator) || role.permissions?.has(P.ManageGuild))) {
        return `"${role.name}" comes with ${role.permissions.has(P.Administrator) ? 'Administrator' : 'Manage Server'}. For safety, the bot does not give out a role like that here.`;
    }
    if (!role.editable) return `The bot cannot give "${role.name}". It needs the Manage Roles permission, and its own role has to be above that one.`;
    return null;
}

/** Why `userId` cannot put this role on a reward list, or null. */
export async function refuseReward(guild, userId, roleId, opts = {}) {
    const role = guild.roles.cache.get(String(roleId));
    if (!role) return cannotGive(null);
    return refuseRole(await actorIn(guild, userId), role) || cannotGive(role, opts);
}

/** The role ids in a setting, whatever it is kept in: one id, a list, or a list as text. */
export const roleIdsIn = (value) => [...new Set((JSON.stringify(value ?? null) ?? '').match(/\d{15,25}/g) ?? [])];

/**
 * Why `userId` cannot save these roles in a setting that gives them out, or null. What is set stays, whoever saves the rest of the page.
 * @param {object|null} guild  null when the bot is not there or still starting: then nothing new is saved or switched on
 * @param {Record<string, unknown>} wanted  place -> the role id(s) that would be saved there
 * @param {Record<string, unknown>} saved   place -> the role id(s) that are there now. The role for moderators is a new one for VIPs.
 * @param {{ noStaff?: boolean, keptOut?: boolean, anew?: boolean }} [opts]  anew: this save switches the setting on, or lets other people have its roles. A
 *        role with staff permissions is then asked about as well when it is set already.
 */
export async function refuseNewRewards(guild, userId, wanted, saved = {}, { noStaff = false, keptOut = false, anew = false } = {}) {
    for (const [place, value] of Object.entries(wanted)) {
        const has = new Set(roleIdsIn(saved[place]));
        for (const id of roleIdsIn(value)) {
            if (has.has(id) && !(anew && (!guild || powersOf(guild.roles.cache.get(id)).length))) continue;
            const no = guild ? await refuseReward(guild, userId, id, { noStaff, keptOut }) : 'The bot could not look at this server just now, so nothing was saved. Try again in a minute.';
            if (no) return no;
        }
    }
    return null;
}

/** The staff permissions a role brings, by name. What everybody in the server can do anyway is left out: roles made in Discord start with it. */
export function powersOf(role) {
    const everyone = new Set(dangerousIn(role?.guild?.roles?.everyone?.permissions?.bitfield));
    return dangerousIn(role?.permissions?.bitfield).filter((flag) => !everyone.has(flag)).map(spaced);
}

/** What a role with staff power brings with it, for the place where it is set up; '' for an ordinary role. */
export function powerWarning(role) {
    const powers = powersOf(role);
    return powers.length ? `Check this: "${role.name}" comes with ${powers.join(', ')}. Everybody who gets the role can do that.` : '';
}

/** The roles that keep somebody out or mark them: what each is called, and the page it is chosen on. */
export const KEPT_OUT = Object.freeze({
    quarantine: ['quarantine role', 'Quarantine'],
    mute: ['mute role', 'Moderation'],
    avatars: ['role for flagged avatars', 'Avatar protection'],
    names: ['role for flagged names', 'Name filters'],
    spammers: ['role for flagged spammers', 'Join gate and anti-nuke'],
});

/**
 * Why the bot does not put a member it keeps out into this role, or null: with staff permissions it would let them in everywhere.
 * @param {keyof typeof KEPT_OUT} what
 * @returns {{ text: string, fix: string, line: string } | null}  line: both sentences
 */
export function keptOutProblem(role, what) {
    const powers = powersOf(role);
    if (!powers.length) return null;
    const [name, page] = KEPT_OUT[what];
    const text = `The ${name} has ${powers.join(', ')}, so I did not give it.`, fix = `Choose another one on the ${page} page.`;
    return { text, fix, line: `${text} ${fix}` };
}

export default { KEPT_OUT, cannotGive, keptOutProblem, powersOf, powerWarning, refuseNewRewards, refuseReward, roleIdsIn };
