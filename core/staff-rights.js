/*
 * May this person do this to that member, or hand out that role, through the bot? (29 December 2026)
 *
 * Manage Server opens the dashboard and /admin, and a bot-manager role opens the dashboard. Neither of them is Ban Members, so
 * everything that acts on a member or a role for somebody asks here first and gives the answer Discord itself would give:
 *
 *   const actor = await actorIn(guild, userId);          null when they are not in the server (or Discord did not answer)
 *   refuseAction(actor, 'ban', member)                   null, or the sentence that says why not (no member: the permission only)
 *   await refuseAbout(actor, 'report', userId)           the same for somebody known by their id: the rank counts while they are a member
 *   refuseRole(actor, role, { give: true })              the same for giving or taking a role
 *   refusePing(actor, role)                              the same for having the bot ping a role
 *   await refusePosting(actor, channel)                  the same for having the bot post in a channel
 *   await refusePostBy(interaction, channel)             the same in one step, for a command or a form
 *   await refusePingBy(interaction, role)               the same for a ping, @everyone too
 *   await refuseSettingsBy(interaction, was, patch, keys)  both, for a command that changes what a feature posts
 *   await refusePostChange(guild, userId, { was, now })  both, for saving something the bot posts later, with or without a ping
 *   canReadChannel(actor, channelId)                     may they read that channel in Discord
 *   await mayWriteIn(actor, channel)                     may they write there, so that the bot may post there for them
 *
 * The server owner, everybody with Administrator and the CertiFried team are limited only by what the bot can do. Anybody else needs
 * the matching Discord permission, must rank above the member or the role (the Roles page's rule, core/role-manager-logic.js), and
 * cannot hand out a role with a powerful permission they do not have themselves (core/anti-nuke-logic.js DANGEROUS_PERMISSIONS).
 * Whether the BOT can do it (member.bannable, role.editable) stays with the caller. Pure apart from fetching the member.
 *
 * Discord lets a server give Manage Channels, Manage Messages or Manage Roles ("Manage Permissions") in one channel only, for example to
 * the owner of a voice room, and `interaction.memberPermissions` counts that. It is enough to purge or lock that channel; what is done to
 * a member or with a role counts in the whole server, so there the rights of the member's roles are asked.
 */
import { ChannelType, PermissionFlagsBits as P, PermissionsBitField } from 'discord.js';
import { isSuperAdmin } from '../utils/constants.js';
import { actorAuthority, canManageRole } from './role-manager-logic.js';
import { dangerousIn } from './anti-nuke-logic.js';

/** action -> [permission, its name in Discord, another one that will do]. Discord has no permission for a warning: only the rank counts there. */
const NEEDS = Object.freeze({
    ban: [P.BanMembers, 'Ban Members'],
    unban: [P.BanMembers, 'Ban Members'],
    kick: [P.KickMembers, 'Kick Members'],
    mute: [P.ModerateMembers, 'Timeout Members'],
    unmute: [P.ModerateMembers, 'Timeout Members'],
    warn: [null, null],
    quarantine: [P.ManageRoles, 'Manage Roles'],
    role: [P.ManageRoles, 'Manage Roles'],
    purge: [P.ManageMessages, 'Manage Messages'],
    channel: [P.ManageChannels, 'Manage Channels'],   // slowmode, lock, unlock
    report: [P.ModerateMembers, 'Timeout Members'],   // to the shared ban list
    scam: [P.ModerateMembers, 'Timeout Members'],     // members' reports about scammers and sellers, and the watchlist
    case: [P.ModerateMembers, 'Timeout Members', P.ManageGuild],   // notes and changes to a case; on the website a warning too
});
/** All that Discord leaves somebody who is timed out. discord.js still counts what their roles allow. */
const LEFT_IN_TIMEOUT = new PermissionsBitField([P.ViewChannel, P.ReadMessageHistory]);
/** How an action reads in "so you cannot … them", where its own name does not fit. */
const SAID = Object.freeze({ case: 'write about', scam: 'decide about' });

/** These act on the channel the command is used in. */
const IN_THE_CHANNEL = new Set(['purge', 'channel']);

/**
 * Who is asking, read live.
 * @param {import('discord.js').Guild} guild
 * @param {string} userId
 * @param {{ member?: import('discord.js').GuildMember|null, permissions?: import('discord.js').PermissionsBitField|null }} [known]
 *        permissions: a command's `interaction.memberPermissions`, which also count the channel's own rules
 * @returns {Promise<{ id: string, guild: object, member: object|null, free: boolean, permissions: object, everywhere: object, top: number } | null>}
 *          free: limited only by the bot; everywhere: what they may do in the whole server, without the rules of one channel
 */
export async function actorIn(guild, userId, { member = null, permissions = null } = {}) {
    const id = String(userId);
    if (isSuperAdmin(id)) return { id, guild, member, free: true, permissions: guild.members?.me?.permissions ?? null, everywhere: guild.members?.me?.permissions ?? null, top: Infinity };
    const m = member ?? await guild.members.fetch(id).catch(() => null);
    const isOwner = guild.ownerId === id;   // known without the member, so a failed lookup never locks the owner out
    if (!m && !isOwner) return null;
    const free = isOwner || !!m.permissions?.has(P.Administrator);
    const timedOut = !free && m.communicationDisabledUntilTimestamp > Date.now();   // administrators cannot be timed out
    return { id, guild, member: m, free, permissions: timedOut ? LEFT_IN_TIMEOUT : permissions ?? m?.permissions ?? null, everywhere: timedOut ? LEFT_IN_TIMEOUT : m?.permissions ?? null, top: m?.roles?.highest?.position ?? 0 };
}

/** Discord: Unknown Member, Unknown User */
const UNKNOWN = new Set([10007, 10013]);
/** A member as Discord has them now, not as some cache does; null when they are not in the server. Throws when Discord does not answer. */
export const liveMember = (guild, userId) => guild.members.fetch({ user: String(userId), force: true })
    .catch((err) => { if (UNKNOWN.has(Number(err?.code))) return null; throw err; });

const NOT_HERE = 'You are not in this server, or Discord did not answer just now. Try again in a moment.';
const nameOf = (member) => member.user?.tag ?? member.user?.username ?? member.displayName ?? 'That member';

/** Why this person may not do `action` (to `target`, when there is one), or null. */
export function refuseAction(actor, action, target = null) {
    const [flag, permission, instead] = NEEDS[action];
    if (!actor) return NOT_HERE;
    if (actor.free) return null;
    const have = IN_THE_CHANNEL.has(action) ? actor.permissions : actor.everywhere;
    if (flag && !have?.has(flag) && !(instead && have?.has(instead))) return `You need the ${permission} permission in this server to do that.`;
    if (target && (target.id === actor.guild.ownerId || (target.roles?.highest?.position ?? 0) >= actor.top)) {
        return `${nameOf(target)} has the same rank as you or a higher one, so you cannot ${SAID[action] ?? action} them.`;
    }
    return null;
}

/** refuseAction() for somebody who may not be in the server: then only the permission counts. */
export async function refuseAbout(actor, action, userId) {
    const right = refuseAction(actor, action);
    if (right || actor.free) return right;
    let member;
    try { member = await liveMember(actor.guild, userId); } catch { return 'Discord did not answer just now. Try again in a moment.'; }
    return member ? refuseAction(actor, action, member) : null;
}

/** 'BanMembers' -> 'Ban Members' */
export const spaced = (flag) => flag.replace(/([a-z])([A-Z])/g, '$1 $2');

/** Why this person may not give (or with give: false, take) this role through the bot, or null. */
export function refuseRole(actor, role, { give = true } = {}) {
    const right = refuseAction(actor, 'role');
    if (right) return right;
    const check = canManageRole(role, {
        guildId: actor.guild.id,
        botTop: actor.guild.members?.me?.roles?.highest?.position ?? 0,
        actor: actorAuthority({ isOwner: actor.free, topPosition: actor.top }),
    });
    if (!check.ok) return role ? `"${role.name}" cannot be ${give ? 'given' : 'taken away'}. ${check.reason}` : check.reason;
    if (!give || actor.free) return null;
    const missing = dangerousIn(role.permissions?.bitfield).filter((flag) => !actor.everywhere?.has(P[flag]));
    return missing.length
        ? `"${role.name}" comes with permissions you do not have yourself (${missing.map(spaced).join(', ')}), so you cannot give it.`
        : null;
}

/** Why this person may not have the bot ping this role ('everyone': @everyone), or null: Discord's rule for what they write themselves. */
export function refusePing(actor, role) {
    if (!actor) return NOT_HERE;
    if (role === 'everyone') return actor.free || actor.permissions?.has(P.MentionEveryone) ? null : 'You cannot ping everyone yourself, so the bot cannot do it for you.';
    if (!role || role.id === actor.guild.id) return 'Choose a role of this server to ping, other than @everyone.';
    if (actor.free || role.mentionable || actor.permissions?.has(P.MentionEveryone)) return null;
    return `You cannot ping "${role.name}" yourself, so the bot cannot do it for you. Somebody who may mention every role can choose it, or the role can be made mentionable in Discord.`;
}

/** Why this person may not have the bot post in this channel, or null: they have to be able to read it and write in it themselves. */
export async function refusePosting(actor, channel) {
    if (!actor) return NOT_HERE;
    if (!channel?.isTextBased?.()) return 'Choose a text channel of this server.';
    return await mayWriteIn(actor, channel) ? null
        : `You cannot write in #${channel.name} yourself, so the bot cannot do it for you. Choose a channel you can read and write in.`;
}

/** The same for whoever uses this command or sends this form. */
export const refusePostBy = async (interaction, channel) => refusePosting(await actorIn(interaction.guild, interaction.user.id, { member: interaction.member }), channel);

/** Why whoever uses this command may not have the bot ping that role, or @everyone, or null. */
export async function refusePingBy(interaction, role) {
    const actor = await actorIn(interaction.guild, interaction.user.id, { member: interaction.member });
    if (role?.id !== interaction.guild.id) return refusePing(actor, role);
    return !actor ? NOT_HERE : actor.free || actor.permissions?.has(P.MentionEveryone) ? null
        : 'You cannot ping everyone yourself, so the bot cannot do it for you.';
}

/**
 * Why whoever uses this command may not save this change of a feature's settings, or null (refusePostChange).
 * @param {object} was    the settings as they are saved
 * @param {object} patch  what the command changes
 * @param {{ on: string, channel: string, role: string }} keys  what these are called in the settings
 */
export function refuseSettingsBy(interaction, was, patch, keys) {
    const pick = (settings) => Object.fromEntries(Object.entries(keys).map(([what, key]) => [what, settings[key]]));
    return refusePostChange(interaction.guild, interaction.user.id, { was: pick(was), now: pick({ ...was, ...patch }), member: interaction.member });
}

/**
 * Why this person may not save something the bot posts later, or null. `was` is what is saved (or null) and `now` what would be, both
 * as { on, role, channel, ...whatever else decides what is said and when }, in ids and plain values.
 *   channel   a newly chosen one has to be one they can read and write in themselves
 *   role      whoever chooses it, changes anything about the post while it is set, or switches the post on, needs the right to ping
 *             it. Checking only a new role would let anybody have the saved one pinged with their own words.
 * Switching off and taking the role out stay open to everybody who may open the page. `member`: the person, when they are at hand.
 */
export async function refusePostChange(guild, userId, { was, now, member = null }) {
    const changed = (key) => (now[key] || null) !== (was?.[key] || null);
    const post = now.channel && changed('channel');
    const ping = now.role && ((now.on && !was?.on) || Object.keys(now).some((key) => key !== 'on' && changed(key)));
    if (!post && !ping) return null;
    const actor = await actorIn(guild, userId, { member });
    return (post && await refusePosting(actor, guild.channels.cache.get(now.channel))) || (ping && refusePing(actor, now.role === 'everyone' ? now.role : guild.roles.cache.get(now.role))) || null;
}

/** A voice or stage channel. Its chat is only for people who may enter it: Discord asks for Connect too, also of somebody who sees the channel. */
const hasRoom = (channel) => channel.type === ChannelType.GuildVoice || channel.type === ChannelType.GuildStageVoice;

/**
 * Seeing the channel a private thread hangs under does not open the thread (support tickets are often private threads): that takes being
 * in it, or managing threads. True for every other channel.
 */
const mayEnter = async (actor, channel, can) => channel.type !== ChannelType.PrivateThread || can.has(P.ManageThreads)
    || !!await channel.members.fetch(actor.id).catch(() => null);

/**
 * Can this person read that channel in Discord? The owner and administrators read every channel, also one that is gone by now; for
 * anybody else a channel that no longer exists is one they cannot read.
 */
export async function canReadChannel(actor, channelId) {
    if (!actor) return false;
    if (actor.free) return true;
    const { channels } = actor.guild;
    const channel = channels.cache.get(channelId) ?? await channels.fetch(channelId).catch(() => null);   // an archived thread is not cached
    const can = channel?.permissionsFor?.(actor.member);
    if (!can?.has(P.ViewChannel) || (hasRoom(channel) && !can.has(P.Connect))) return false;
    return mayEnter(actor, channel, can);
}

/** Can this person write in that text channel or thread in Discord? */
export async function mayWriteIn(actor, channel) {
    if (!actor) return false;
    if (actor.free) return true;
    const needs = [P.ViewChannel, channel.isThread?.() ? P.SendMessagesInThreads : P.SendMessages, ...(hasRoom(channel) ? [P.Connect] : [])];
    const can = channel.permissionsFor?.(actor.member);
    return !!can?.has(needs) && mayEnter(actor, channel, can);
}

export default { actorIn, liveMember, refuseAction, refuseAbout, refuseRole, refusePing, refusePosting, refusePostBy, refusePingBy, refuseSettingsBy, refusePostChange, canReadChannel, mayWriteIn };
