/*
 * Invite links that give a role (29 December 2026): the Utilities page, and the guest links of /systems temp-access invite.
 *
 * Discord gives the role itself the moment somebody accepts such a link (role_ids of Create Channel Invite), also to people who are in the
 * server already, and it stays when the link ends. For that the bot needs Create Invite in the channel and Manage Roles, and its own role has
 * to be above the one it gives. Nothing here counts uses or gives a role.
 *
 *   createInviteLink(guild, userId, form)   { link }, or { error }: a sentence for the page
 *   listInviteLinks(guild)                  { links, problem }: every link that gives a role, those made in Discord too, and ours that ended
 *   endInviteLink(guild, userId, code)      deletes it in Discord; one that has ended goes from the list. null, or the sentence why not
 *   roleInvite(guild, channel, options)     the request itself. Throws InviteProblem with a sentence for whoever asked
 *
 * role_invites (migration 703) has what Discord does not keep: what a link is for, who made it, and that it was there. Who came with a link is
 * in the join log (invite_tracker_logs, 180 days). Tested in tests/role-invites.test.js.
 */
import { ChannelType as C, PermissionFlagsBits as P, Routes } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { everyone } from './all-members.js';
import { CANNOT_SEE, channelName, channelTag, isHiddenChannel } from './hidden-channels.js';
import { cannotGive, refuseReward } from './reward-roles.js';
import { actorIn, refuseAction } from './staff-rights.js';

const DAY = 86_400;
/** How long a link can last: the choices Discord itself has. */
export const LIFETIMES = Object.freeze([[1800, '30 minutes'], [3600, '1 hour'], [21_600, '6 hours'], [43_200, '12 hours'], [DAY, '1 day'], [7 * DAY, '7 days'], [0, 'Never']]);
export const MOST_USES = 100;   // Discord's limit
const LABEL_CHARS = 80;
const INVITABLE = new Set([C.GuildText, C.GuildAnnouncement, C.GuildVoice, C.GuildStageVoice, C.GuildForum, C.GuildMedia]);
const FORBIDDEN = new Set([50001, 50013]);   // Missing Access, Missing Permissions

export class InviteProblem extends Error {}

/** "7 days", "90 minutes" */
function lasting(seconds) {
    const known = LIFETIMES.find(([s]) => s === seconds && s);
    return known ? known[1] : `${Math.round(seconds / 60)} minutes`;
}

/** What the server's own Invite link rules say against such a link, or null: events/inviteCreate.js deletes every link that breaks them. */
async function againstRules(guildId, { maxAge, maxUses }) {
    const [[rule]] = await pool.execute('SELECT single_use_only, max_age_seconds FROM invite_policy WHERE guild_id = ?', [guildId]);
    if (Number(rule?.single_use_only) !== 1) return null;
    const longest = Number(rule.max_age_seconds) || 7 * DAY;
    return maxUses === 1 && maxAge > 0 && maxAge <= longest ? null
        : `The Invite link rules of this server only allow links for one use that end within ${lasting(longest)}. Make it like that, or change those rules first.`;
}

/** Discord's own object for the new invite. maxAge in seconds (0: never), maxUses 0 to 100 (0: no limit). */
export async function roleInvite(guild, channel, { roleIds, maxAge, maxUses, reason }) {
    if (!channel.permissionsFor(guild.members.me)?.has([P.ViewChannel, P.CreateInstantInvite])) throw new InviteProblem(`The bot needs Create Invite in ${channelTag(channel)}.`);
    const no = roleIds.map((id) => cannotGive(guild.roles.cache.get(id))).find(Boolean) ?? await againstRules(guild.id, { maxAge, maxUses });
    if (no) throw new InviteProblem(no);
    try {
        return await guild.client.rest.post(Routes.channelInvites(channel.id), { body: { max_age: maxAge, max_uses: maxUses, unique: true, role_ids: roleIds }, reason });
    } catch (err) {
        // Discord also refuses a role with a permission the bot does not have itself.
        const why = Number(err?.code) === 50013 ? `the bot needs Create Invite in ${channelTag(channel)} and Manage Roles, and every permission the role comes with` : err.message;
        throw new InviteProblem(`Discord did not make the link: ${why}.`);
    }
}

/** Can this person make an invite to that channel in Discord themselves? */
const mayInviteTo = (actor, channel) => actor.free || !!channel.permissionsFor(actor.member)?.has([P.ViewChannel, P.CreateInstantInvite]);

/**
 * @param {import('discord.js').Guild} guild
 * @param {string} userId   who asks: they must be able to give the roles by hand and to invite to the channel
 * @param {{ channel_id: string, role_ids: string[]|string, max_age: number|string, max_uses: number|string, label?: string }} form
 */
export async function createInviteLink(guild, userId, form) {
    const channel = guild.channels.cache.get(String(form?.channel_id ?? ''));
    if (!INVITABLE.has(channel?.type)) return { error: 'Choose the channel people land in.' };
    if (isHiddenChannel(channel)) return { error: CANNOT_SEE };
    const roleIds = [...new Set([form.role_ids].flat().map((id) => String(id ?? '')))].filter((id) => id !== guild.id && guild.roles.cache.has(id));
    if (!roleIds.length) return { error: 'Choose at least one role.' };
    const [maxAge, maxUses] = [Number(form.max_age), Number(form.max_uses || 0)];
    if (!LIFETIMES.some(([s]) => s === maxAge) || String(form.max_age ?? '') === '') return { error: 'Choose when the link ends.' };
    if (!Number.isInteger(maxUses) || maxUses < 0 || maxUses > MOST_USES) return { error: `Discord allows 1 to ${MOST_USES} uses, or 0 for no limit.` };
    const label = String(form.label ?? '').trim().slice(0, LABEL_CHARS);

    const actor = await actorIn(guild, userId);
    for (const id of roleIds) {
        const no = await refuseReward(guild, userId, id, { noStaff: true });
        if (no) return { error: no };
    }
    if (!mayInviteTo(actor, channel)) return { error: `You need Create Invite in ${channelTag(channel)} to make a link to it.` };
    let invite;
    try {
        invite = await roleInvite(guild, channel, { roleIds, maxAge, maxUses, reason: `Invite link on the dashboard, by ${actor.member?.user?.tag ?? userId}${label ? `: ${label}` : ''}` });
    } catch (err) {
        if (err instanceof InviteProblem) return { error: err.message };
        throw err;
    }
    try {
        await pool.execute(
            `INSERT INTO role_invites (guild_id, code, channel_id, role_ids, label, max_uses, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE label = VALUES(label)`,
            [guild.id, invite.code, channel.id, roleIds.join(','), label || null, maxUses, String(userId)]);
    } catch (err) {
        logger.warn(`[RoleInvites] the note about ${invite.code} was not saved: ${err.message}`, { guildId: guild.id });   // the link itself works
    }
    logger.info(`[RoleInvites] ${userId} made ${invite.code} for ${roleIds.length} role(s)`, { guildId: guild.id });
    return { link: describe(guild, invite.code, { invite, row: { channel_id: channel.id, role_ids: roleIds.join(','), label } }) };
}

/** One link for the page. invite: Discord's object, null when it has ended; row: ours, null when it was made in Discord. */
function describe(guild, code, { invite = null, row = null, guest = false, joined = [], members = null }) {
    const roles = (row ? row.role_ids.split(',').map((id) => ({ id })) : invite.roles)
        .map(({ id, name }) => ({ id: String(id), name: guild.roles.cache.get(String(id))?.name ?? name ?? 'deleted role' }));
    const channel = guild.channels.cache.get(row?.channel_id ?? invite.channel?.id) ?? invite?.channel;
    return {
        code, url: `https://discord.gg/${code}`, roles, ended: !invite,
        label: row?.label || (guest ? 'Temporary guests' : ''),
        channel: channel?.name ? (channel.isVoiceBased?.() ? channelName(channel) : channelTag(channel)) : null,
        uses: invite ? Number(invite.uses) || 0 : null, maxUses: Number(invite ? invite.max_uses : row.max_uses) || 0, endsAt: invite?.expires_at ?? null,
        // Made in Discord by a person; the bot is the inviter of its own links.
        madeBy: row || !invite.inviter || invite.inviter.bot ? null : invite.inviter.global_name || invite.inviter.username,
        joined: joined.length, here: members ? joined.filter((id) => members.has(id)).length : null,
    };
}

/** Every link of the server that gives a role: the newest first, then ours that have ended. problem: why the links cannot be read, or null. */
export async function listInviteLinks(guild) {
    let live;
    try {
        live = await guild.client.rest.get(Routes.guildInvites(guild.id));
    } catch (err) {
        if (!FORBIDDEN.has(Number(err?.code))) throw err;
        return { links: [], problem: 'The bot needs Manage Server to see the invite links of this server.' };
    }
    const [[rows], [guests]] = await Promise.all([
        pool.execute('SELECT code, channel_id, role_ids, label, max_uses, created_at FROM role_invites WHERE guild_id = ? ORDER BY created_at DESC, code', [guild.id]),
        pool.execute('SELECT invite_code FROM temp_access_invites WHERE guild_id = ?', [guild.id]),
    ]);
    const ours = new Map(rows.map((r) => [r.code, r])), guestCodes = new Set(guests.map((g) => g.invite_code));
    const shown = live.filter((i) => i.roles?.length || ours.has(i.code)).sort((a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0));
    const codes = [...shown.map((i) => i.code), ...rows.filter((r) => !live.some((i) => i.code === r.code)).map((r) => r.code)];
    if (!codes.length) return { links: [], problem: null };

    // Somebody who left and came back counts once, for the link they used last.
    const [joins] = await pool.query("SELECT user_id, invite_code FROM invite_tracker_logs WHERE guild_id = ? AND event_type = 'join' AND invite_code IN (?) ORDER BY id", [guild.id, codes]);
    const lastLink = new Map(joins.map((j) => [String(j.user_id), j.invite_code]));
    const { members, complete } = lastLink.size ? await everyone(guild, { timeMs: 15_000, freshMs: 10 * 60_000 }) : { members: null, complete: false };
    const byCode = new Map(shown.map((i) => [i.code, i]));
    return {
        links: codes.map((code) => describe(guild, code, {
            invite: byCode.get(code), row: ours.get(code), guest: guestCodes.has(code),
            joined: [...lastLink].filter(([, c]) => c === code).map(([id]) => id), members: complete ? members : null,
        })),
        problem: null,
    };
}

export async function endInviteLink(guild, userId, code) {
    const actor = await actorIn(guild, userId);
    const may = (flag) => actor?.permissions?.has(flag);
    if (!actor || !(actor.free || may(P.ManageGuild) || may(P.ManageChannels))) return refuseAction(actor, 'channel') ?? 'You need Manage Server in this server to do that.';
    // Only a link of this server: a code alone does not say whose it is.
    const live = (await guild.client.rest.get(Routes.guildInvites(guild.id))).find((i) => i.code === code);
    const [[row]] = await pool.execute('SELECT code FROM role_invites WHERE guild_id = ? AND code = ?', [guild.id, code]);
    if (live && (row || live.roles?.length)) await guild.client.rest.delete(Routes.invite(code), { reason: `Deleted on the dashboard by ${actor.member?.user?.tag ?? userId}` });
    else if (row) await pool.execute('DELETE FROM role_invites WHERE guild_id = ? AND code = ?', [guild.id, code]);
    else return 'That link is no longer there. Reload the page.';
    return null;
}

export default { LIFETIMES, MOST_USES, InviteProblem, roleInvite, createInviteLink, listInviteLinks, endInviteLink };
