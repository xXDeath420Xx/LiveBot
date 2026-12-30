/*
 * One moderation action on one member, the same whoever asks and wherever:
 *   /warn, /timeout, /kick, /admin mod … and what people type      commands/admin/admin-mod-handler.js
 *   the buttons on a member's page of the dashboard                dashboard/routes/api/features/member-moderation.js
 *
 *   const out = await warn(by, user, { reason });      { ok, text, caseNumber?, dm?, line? }
 *
 * warn, timeout, endTimeout, kick, ban, unban and note check who asks (core/staff-rights.js: the Discord permission and the rank) and
 * whom it is about (the bot's owner, a protected role, the bot's own rank), act, record a case, tell the member when the Moderation
 * page says so, and post to the mod log and the server log (core/moderation-manager.js). editCase and removeCase change a case.
 *
 * `by`: the interaction of a command, or fromDashboard(guild, user) for a button on the website.
 * `text` tells the person who asked what happened, or why nothing did. `dm`: 'sent', 'off' (switched off on the Moderation page),
 * 'failed', or null when there was nobody to tell. `line`: something for the public line of the Moderation page (postPublicAction).
 */
import { PermissionFlagsBits as P } from 'discord.js';
import logger from '../utils/logger.js';
import { isSuperAdmin } from '../utils/constants.js';
import { isProtectedFromBanCommands } from '../utils/owner-protection.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { CASE_TYPE_LABEL, caseById, caseRef, deleteCase, putCaseBack, setCaseReason } from './infraction-cases.js';
import { postModNote } from './mod-log-notes.js';
import { describeMinutes, getModerationSettings, protectedRoleFor, recordInfraction, sendModerationDm } from './moderation-manager.js';
import { liftMuteRole } from './mute-role.js';
import { keptOutProblem } from './reward-roles.js';
import { actorIn, liveMember, refuseAction } from './staff-rights.js';
import { banReasonWithMarker, unixSeconds } from './timed-moderation-logic.js';
import { cancelPendingBans, closeTempBanRow, createTempBanRow, findTimerForBan, getActiveTempRole, rescheduleTempBan } from './timed-moderation-manager.js';

const UNKNOWN_BAN = 10026;
const PAST = Object.freeze({ warn: 'warned', mute: 'muted', kick: 'kicked', ban: 'banned', quarantine: 'quarantined' });

const no = (text) => ({ ok: false, text });
const nameOf = (user) => user.tag ?? user.username ?? user.id;
const told = ({ sent, why }) => (sent ? 'sent' : why === 'switched off' ? 'off' : why === 'not applicable' ? null : 'failed');
/** The reason for Discord's audit log, where every action is the bot's: at most 512 characters, and who it was on the website. */
const auditReason = (by, reason) => (by.where ? `${by.user.username} (${by.where.toLowerCase()}): ${reason || 'No reason given'}` : reason ?? undefined)?.slice(0, 512);

export { liveMember };

/** Somebody who pressed a button on the website: who they are and what they may do in Discord at this moment. */
export async function fromDashboard(guild, user) {
    const member = await liveMember(guild, user.id);
    const known = member || guild.ownerId === user.id || isSuperAdmin(user.id);
    return {
        guild, client: guild.client, where: 'Dashboard',
        user: member?.user ?? { id: user.id, username: user.username, tag: user.username },
        actor: known ? await actorIn(guild, user.id, { member }) : null,
    };
}

// ── who may do what to whom ──────────────────────────────────────────────────

/** Why this person may not do that (to this member), or null: the Discord permission and the rank. */
export async function refusedBy(by, action, member = null) {
    const actor = 'actor' in by ? by.actor : await actorIn(by.guild, by.user.id, { member: by.member, permissions: by.memberPermissions });
    return refuseAction(actor, action, member);
}

/** Why nobody may do that to this member with the bot: one of the Moderation page's protected roles. */
export async function protectedText(by, target, action) {
    const role = await protectedRoleFor(by.guild, target);
    return role ? `${target.tag ?? target.user?.tag ?? 'This member'} has the protected role "${role.name}", so they cannot be ${PAST[action]} with bot commands. The protected roles are set on the dashboard's Moderation page.` : null;
}

/**
 * Why `by` cannot do this to `user`, or null.
 * @param {'warn'|'mute'|'unmute'|'kick'|'ban'|'unban'|'note'} action
 * @param {import('discord.js').GuildMember|null} member   the same person, when they are in the server
 */
export async function whyNot(by, action, user, member) {
    const past = PAST[action];
    if (past && isProtectedFromBanCommands(user.id)) return `This user is the bot owner / developer and cannot be ${past} through this bot.`;
    if (past && user.id === by.user.id) return `You cannot ${action} yourself.`;
    if (action === 'warn' && user.bot) return 'You cannot warn a bot.';
    // The website takes any user ID, and the bot would write the warning to somebody who was never here.
    if (!member && (['kick', 'mute', 'unmute'].includes(action) || (by.where && action === 'warn'))) return 'Could not find that user in the server.';
    // Discord has no permission for a warning. A command asked for one before it ran; on the website it is asked here.
    const right = by.where && action === 'warn' ? await refusedBy(by, 'case') : null;
    const refused = right ?? await refusedBy(by, action === 'note' ? 'case' : action, member);
    if (refused) return refused;
    if (action === 'mute' && member.permissions.has(P.ModerateMembers)) return 'You cannot mute another moderator.';
    if (action === 'mute' && !member.moderatable) return 'I cannot mute this user. They may have a higher role than me.';
    if (member && ((action === 'kick' && !member.kickable) || (action === 'ban' && !member.bannable))) return `I cannot ${action} this user. They may have a higher role than me or I lack permissions.`;
    return past ? protectedText(by, member ?? user, action) : null;
}

/** Looks the member up when the caller did not, asks whyNot, and runs `act` when nothing is in the way. Never throws. */
async function doIt(by, action, user, given, act) {
    const member = given === undefined ? await by.guild.members.fetch(user.id).catch(() => null) : given;
    const why = await whyNot(by, action, user, member);
    if (why) {
        logger.info(`[Moderation] Refused ${action}: ${why}`, { guildId: by.guild.id, actor: by.user.id, target: user.id });
        return no(why);
    }
    try {
        return await act(member);
    } catch (error) {
        logger.error(`[Moderation] ${action} failed`, { guildId: by.guild.id, target: user.id, code: error.code, error: error.message, stack: error.stack });
        return no(`An unexpected error occurred while trying to ${action} this user.`);
    }
}

// ── the actions ──────────────────────────────────────────────────────────────

/** `member`, here and below: when the caller has them already (null = not in the server). */
export const warn = (by, user, { reason, member }) => doIt(by, 'warn', user, member, async () => {
    const saved = await recordInfraction(by, user, 'Warn', reason);
    if (!saved) return no('The warning could not be recorded, so it was not issued. The error has been logged — please try again.');
    const dm = told(await sendModerationDm(by.guild, user, 'warn', { reason, moderator: by.user }));
    return { ok: true, text: `Successfully warned ${nameOf(user)}${reason ? ` for: ${reason}` : '.'}`, caseNumber: saved.caseNumber, dm, line: {} };
});

/** Something to remember about a member, for staff only: they are not told, and no rule counts it. */
export const note = (by, user, { reason, member }) => doIt(by, 'note', user, member, async () => {
    const saved = await recordInfraction(by, user, 'Note', reason);
    return saved ? { ok: true, text: `Added a note about ${nameOf(user)}.`, caseNumber: saved.caseNumber, dm: null } : no('The note could not be saved. Try again in a few minutes.');
});

/** `cut`: the length was shortened to the most Discord allows. */
export const timeout = (by, user, { ms, reason, cut = false, member }) => doIt(by, 'mute', user, member, async (them) => {
    const minutes = Math.floor(ms / 60_000);
    const length = describeMinutes(minutes) || `${Math.round(ms / 1000)} seconds`;
    await them.timeout(ms, auditReason(by, reason));
    const saved = await recordInfraction(by, user, 'Mute', reason, minutes);
    const dm = told(await sendModerationDm(by.guild, user, 'mute', { reason, durationMinutes: minutes, expiresAtMs: Date.now() + ms, moderator: by.user }));
    // The mute role follows the timeout (core/mute-role.js), but not one with staff permissions: whoever mutes should know.
    const { mutedRoleId } = await getModerationSettings(by.guild.id);
    const notGiven = keptOutProblem(mutedRoleId ? by.guild.roles?.cache?.get(mutedRoleId) : null, 'mute');
    return {
        ok: true, caseNumber: saved?.caseNumber ?? null, dm, line: { durationText: length },
        text: `Successfully muted ${nameOf(user)} for ${length}${cut ? ', the longest Discord allows' : ''}. Reason: ${reason || 'No reason given'}${notGiven ? `\n${notGiven.line}` : ''}`,
    };
});

export const endTimeout = (by, user, { reason, member }) => doIt(by, 'unmute', user, member, async (them) => {
    // Muted = timed out now, or still holding the server's mute role on its mute timer (the timer
    // removes it within a minute of the timeout ending; core/mute-role.js).
    const timedOut = (them.communicationDisabledUntilTimestamp ?? 0) > Date.now();
    const { mutedRoleId } = await getModerationSettings(by.guild.id);
    const muteRoleTimer = mutedRoleId && them.roles.cache.has(mutedRoleId) ? await getActiveTempRole(by.guild.id, them.id, mutedRoleId) : null;
    if (!timedOut && !muteRoleTimer) return no('This user is not currently muted.');
    if (timedOut) await them.timeout(null, auditReason(by, reason));
    // The member-update event also lifts the role; doing it here as well means it is gone by the
    // time the moderator reads the answer. A second lift finds no timer and does nothing.
    if (muteRoleTimer) await liftMuteRole(them, mutedRoleId, reason || 'Unmuted');
    const saved = await recordInfraction(by, user, 'Unmute', reason);
    const dm = told(await sendModerationDm(by.guild, user, 'unmute', { reason, moderator: by.user }));
    return { ok: true, text: `Successfully unmuted ${nameOf(user)}.`, caseNumber: saved?.caseNumber ?? null, dm };
});

export const kick = (by, user, { reason, member }) => doIt(by, 'kick', user, member, async (them) => {
    const dm = told(await sendModerationDm(by.guild, user, 'kick', { reason, moderator: by.user }));   // afterwards there is no shared server
    await them.kick(auditReason(by, reason));
    const saved = await recordInfraction(by, user, 'Kick', reason);
    return { ok: true, text: `Successfully kicked ${nameOf(user)}.`, caseNumber: saved?.caseNumber ?? null, dm, line: {} };
});

/**
 * @param {{ reason: string|null, duration?: { ms: number, minutes: number }|'permanent'|null, deleteSeconds?: number }} o
 *        duration: null = the server's default ban length (Moderation page), permanent when it has none. A temporary ban is lifted by
 *        jobs/timed-moderation-job.js. deleteSeconds: how far back their messages go too (Discord: up to 7 days)
 */
export const ban = (by, user, { reason, duration = null, deleteSeconds = 0, member }) => doIt(by, 'ban', user, member, async () => {
    const { guild } = by;
    let length = duration === 'permanent' ? null : duration;
    // Before anything else: the same request a second time must not turn a ban of the default length into one for good.
    if (!length && duration !== 'permanent') {
        const { defaultBanMinutes } = await getModerationSettings(guild.id);
        if (defaultBanMinutes) length = { ms: defaultBanMinutes * 60_000, minutes: defaultBanMinutes };
    }
    // Already banned? Then this is about the timer on that ban, not a new ban.
    const there = await guild.bans.fetch({ user: user.id, force: true }).catch((err) => { if (err.code !== UNKNOWN_BAN) throw err; return null; });
    if (there) return changeBan(by, user, there, length, reason);

    // Any timer still pending for this user belongs to a ban that was lifted some other way; a
    // new ban must never be undone by an old timer.
    await cancelPendingBans(guild.id, user.id, 'superseded by a new ban');
    const timerId = length ? await createTempBanRow({ guildId: guild.id, userId: user.id, moderatorId: by.user.id, reason, seconds: length.ms / 1000 }) : null;
    const expiresAtMs = length ? Date.now() + length.ms : null;

    // Before the ban: afterwards the bot usually shares no server with them. Wording, on/off and the
    // appeal link come from the Moderation page (core/moderation-manager.js).
    const dm = told(await sendModerationDm(guild, user, 'ban', { reason, expiresAtMs, durationMinutes: length?.minutes ?? null, permanent: !length, moderator: by.user }));
    const audit = auditReason(by, reason);
    try {
        await guild.members.ban(user, { reason: timerId ? banReasonWithMarker(audit, timerId) : audit, ...(deleteSeconds ? { deleteMessageSeconds: deleteSeconds } : {}) });
    } catch (error) {
        if (timerId) await closeTempBanRow(timerId, 'ban failed to apply').catch((e) => logger.error('[Moderation] Could not close the timer of a failed ban', { timerId, error: e.message }));
        throw error;
    }
    const saved = await recordInfraction(by, user, 'Ban', reason, length?.minutes ?? null);
    const until = expiresAtMs ? unixSeconds(expiresAtMs) : null;
    return {
        ok: true, caseNumber: saved?.caseNumber ?? null, dm, line: { durationText: length ? describeMinutes(length.minutes) : '' },
        text: until ? `Successfully banned ${nameOf(user)} until <t:${until}:f> (<t:${until}:R>). They will be unbanned automatically.` : `Successfully banned ${nameOf(user)}.`,
    };
});

const whereField = (by) => (by.where ? [{ name: 'Where', value: by.where }] : []);

/**
 * A ban on someone who is already banned. With a length: change the end time of the running temporary ban (a permanent ban is not
 * silently turned into a temporary one). Without: make the ban permanent by stopping its timer.
 */
async function changeBan(by, user, there, length, reason) {
    const { guild } = by;
    const name = nameOf(user);
    if (length) {
        const timer = await findTimerForBan(guild.id, user.id, there.reason);
        if (!timer) return no(`${name} is already banned permanently. Unban them first if the ban should be temporary.`);
        await rescheduleTempBan(timer.id, length.ms / 1000, by.user.id, reason);
    } else if (!await cancelPendingBans(guild.id, user.id, `made permanent by ${nameOf(by.user)}`)) {
        return no(`${name} is already banned.`);
    }
    const until = length ? unixSeconds(Date.now() + length.ms) : null;
    const ends = until ? `<t:${until}:f> (<t:${until}:R>)` : null;
    const modLogChannelId = await postModNote(guild, {
        kind: 'warning', title: ends ? 'Temporary ban changed' : 'Temporary ban made permanent',
        fields: [
            { name: 'User', value: `${name} (${user.id})`, inline: true }, { name: 'Moderator', value: `${nameOf(by.user)} (${by.user.id})`, inline: true },
            ...(ends ? [{ name: 'Now ends', value: ends }] : []), { name: 'Reason', value: reason || 'No reason provided' }, ...whereField(by),
        ],
    });
    void logFeatureEvent(() => (guild), 'moderation.banTimer', () => ({
        title: '⏳ Temporary Ban Changed',
        fields: [['Member', userLabel(user)], ['Moderator', userLabel(by.user)], ['Now ends', ends ?? 'Never — the ban is now permanent'], ['Where', by.where ?? null], ['Reason', reason || 'No reason given', false]],
        avoidChannelIds: [modLogChannelId],
    }));
    return { ok: true, dm: null, text: ends ? `${name} was already temporarily banned — the ban now ends ${ends}.` : `${name} was temporarily banned — the timer has been removed, so the ban is now permanent.` };
}

export async function unban(by, userId, { reason }) {
    const refused = await refusedBy(by, 'unban');
    if (refused) return no(refused);
    try {
        const user = await (by.client ?? by.guild.client).users.fetch(userId);
        await by.guild.members.unban(user, auditReason(by, reason));
        // Lifted early: stop any temporary-ban timer so it does not act on a later ban.
        await cancelPendingBans(by.guild.id, user.id, `lifted early by ${nameOf(by.user)}`)
            .catch((e) => logger.error('[Moderation] Could not cancel the temporary-ban timer', { userId: user.id, error: e.message }));
        const saved = await recordInfraction(by, user, 'Unban', reason);
        const dm = told(await sendModerationDm(by.guild, user, 'unban', { reason, moderator: by.user }));
        return { ok: true, user, text: `Successfully unbanned ${nameOf(user)}.`, caseNumber: saved?.caseNumber ?? null, dm, line: {} };
    } catch (error) {
        logger.error('[Moderation] unban failed', { guildId: by.guild.id, target: userId, code: error.code, error: error.message });
        return no(error.code === UNKNOWN_BAN ? 'Could not find a ban for that user ID.' : 'An error occurred. I may be missing Ban Members permission or the User ID is invalid.');
    }
}

// ── one case, afterwards ─────────────────────────────────────────────────────

/** Why `by` may not change or remove this case, or null. `member`: whom it is about, when they are in the server. */
export async function whyNotCase(by, row, member) {
    if (row.type === 'ClearInfractions') return 'This entry says that the history was cleared, so it stays as it is.';
    if (row.user_id === by.user.id && !by.actor?.free) return 'You cannot change a case about yourself.';
    return refusedBy(by, 'case', member);
}

/** In the mod log; the change history of the dashboard keeps the case itself. */
const sayCase = (by, row, what, fields = []) => postModNote(by.guild, {
    kind: 'warning', title: `${caseRef(row)} | ${CASE_TYPE_LABEL[row.type] ?? row.type} | ${what}`,
    fields: [
        { name: 'User', value: `<@${row.user_id}> (${row.user_id})` }, { name: 'Changed by', value: `${nameOf(by.user)} (${by.user.id})` },
        ...fields.map(([name, value]) => ({ name, value: value || 'No reason provided', staff: row.type === 'Note' })), ...whereField(by),
    ],
});
const GONE = 'That case is gone already. Load the member again.';

export async function editCase(by, row, { reason, member }) {
    const why = await whyNotCase(by, row, member);
    if (why) return no(why);
    if (!await setCaseReason(by.guild.id, row.id, reason)) return no(GONE);
    await sayCase(by, row, 'reason changed', [['Reason before', row.reason], ['Reason now', reason]]);
    return { ok: true, text: `${caseRef(row)}: the reason was changed.` };
}

export async function removeCase(by, row, { member }) {
    const why = await whyNotCase(by, row, member);
    if (why) return no(why);
    if (!await deleteCase(by.guild.id, row.id)) return no(GONE);
    await sayCase(by, row, 'removed', [['Reason', row.reason]]);
    return { ok: true, text: `${caseRef(row)} was removed from the history.` };
}

/**
 * Revert of editCase or removeCase from Recent changes (dashboard/routes/api/features/changes.js).
 * @param {{ row: object, reason?: string }} change   the case as it was; reason: what it was changed to (none: it was removed)
 */
export async function undoCaseChange(by, { row, reason }) {
    const why = await whyNotCase(by, row, await liveMember(by.guild, row.user_id));
    if (why) return no(why);
    const ref = caseRef(row);
    if (reason === undefined) {
        if (!await putCaseBack(row)) return no(`${ref} is there already.`);
        await sayCase(by, row, 'put back', [['Reason', row.reason]]);
        return { ok: true, text: `${ref} is in the history again` };
    }
    const now = await caseById(by.guild.id, row.id);
    if (!now) return no(`${ref} was removed since.`);
    if (now.reason !== reason) return no(`The reason of ${ref} was changed again since. Change it on the member's page.`);
    await setCaseReason(by.guild.id, row.id, row.reason);
    await sayCase(by, row, 'reason changed back', [['Reason now', row.reason]]);
    return { ok: true, text: `${ref} has its old reason again` };
}

export default { fromDashboard, liveMember, refusedBy, protectedText, whyNot, warn, note, timeout, endTimeout, kick, ban, unban, whyNotCase, editCase, removeCase, undoCaseChange };
