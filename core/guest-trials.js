/*
 * Trial access for guests: its settings, its invite links and who is on a trial. /systems temp-access and the Channel access page of the
 * dashboard both work through here. How a trial starts, passes and ends: core/temp-access-manager.js and jobs/temp-access-reaper.js.
 *
 * Whoever comes in by a guest link gets the roles that are chosen here, so nobody chooses one that they could not give by hand in Discord
 * (core/staff-rights.js refuseRole).
 */
import { Routes } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { InviteProblem, roleInvite } from './role-invites.js';
import { cannotGive } from './reward-roles.js';
import { actorIn, refuseRole } from './staff-rights.js';
import { getConfig, getTrackedInvites, invalidateConfig, trackInvite, untrackInvite } from './temp-access-manager.js';

/** The uses and the life of an invite link are Discord's limits. */
export const LIMITS = Object.freeze({ trialHours: 720, linkUses: 100, linkHours: 168 });
const DEFAULTS = Object.freeze({ enabled: true, guestRoleId: null, accessRoleIds: [], hours: 24, tellThem: true, keepRole: false, logChannelId: null });
const no = (text) => ({ ok: false, text });
const within = (n, low, high, usual) => (Number.isFinite(Number(n)) && n !== null && n !== '' ? Math.min(high, Math.max(low, Math.round(Number(n)))) : usual);

/** What to say when trials are off and there are guest links. */
export const OPEN_LINKS = 'The guest links still work and give their roles, and without trials whoever comes in by one keeps them. Stop the links if nobody should.';

/** The server's settings, or null when trial access was never set up. */
export async function trialSettings(guildId) {
    const c = await getConfig(guildId);
    return c && {
        enabled: !!Number(c.enabled), guestRoleId: c.temp_role_id, accessRoleIds: c.accessRoleIds, hours: Number(c.trial_hours) || DEFAULTS.hours,
        tellThem: !!Number(c.dm_on_kick), keepRole: !!Number(c.keep_role_on_pass), logChannelId: c.log_channel_id ?? null,
    };
}

/**
 * Save settings; what is left out (undefined) stays as it is.
 * @param {import('discord.js').Guild} guild
 * @param {object} actor   who saves: core/staff-rights.js actorIn()
 * @param {Partial<typeof DEFAULTS>} patch
 * @returns {Promise<{ ok: true, settings: object, oldLinks: boolean, openLinks: boolean } | { ok: false, text: string }>}  oldLinks: there are
 *          guest links from before that still give the roles they were made with, and so start no trial. openLinks: trials are off, and there
 *          are guest links: Discord gives their roles all the same, and nobody takes them back
 */
export async function saveTrialSettings(guild, actor, patch) {
    const was = await trialSettings(guild.id);
    const next = { ...DEFAULTS, ...was, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
    if (!next.guestRoleId) return no('Choose the guest role first.');
    next.accessRoleIds = [...new Set(next.accessRoleIds.map(String))].filter((id) => id !== next.guestRoleId);
    next.hours = within(next.hours, 1, LIMITS.trialHours, DEFAULTS.hours);
    // A role that was chosen before stays without asking: to change the length nobody has to be able to give it.
    const chosen = new Set(was ? [was.guestRoleId, ...was.accessRoleIds] : []);
    for (const id of [next.guestRoleId, ...next.accessRoleIds].filter((r) => !chosen.has(r))) {
        const role = guild.roles.cache.get(id);
        // Every guest who comes in by the link gets it: never one with Administrator or Manage Server (core/reward-roles.js).
        const why = role ? refuseRole(actor, role) || cannotGive(role, { noStaff: true }) : 'One of these roles is not in the server any more. Load the page again.';
        if (why) return no(why);
    }
    if (next.logChannelId && next.logChannelId !== was?.logChannelId && !guild.channels.cache.get(next.logChannelId)?.isTextBased?.()) return no('Choose a text channel for the log.');
    await pool.execute(
        `INSERT INTO temp_access_config (guild_id, enabled, temp_role_id, access_role_ids, trial_hours, dm_on_kick, keep_role_on_pass, log_channel_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), temp_role_id = VALUES(temp_role_id), access_role_ids = VALUES(access_role_ids),
            trial_hours = VALUES(trial_hours), dm_on_kick = VALUES(dm_on_kick), keep_role_on_pass = VALUES(keep_role_on_pass), log_channel_id = VALUES(log_channel_id)`,
        [guild.id, next.enabled ? 1 : 0, next.guestRoleId, JSON.stringify(next.accessRoleIds), next.hours, next.tellThem ? 1 : 0, next.keepRole ? 1 : 0, next.logChannelId || null, actor.id]);
    invalidateConfig(guild.id);
    const rolesOf = (s) => [s.guestRoleId, ...s.accessRoleIds].sort().join();
    const links = was ? (await getTrackedInvites(guild.id)).length : 0;
    const oldLinks = !!was && rolesOf(was) !== rolesOf(next) && links > 0;
    return { ok: true, settings: next, oldLinks, openLinks: !next.enabled && links > 0 };
}

/**
 * Roles every new member gets (Utilities, auto roles) that end a trial the moment it starts: who has a role from somebody else is no guest.
 * @returns {Promise<string[]>} their names
 */
export async function rolesInTheWay(guild, settings) {
    const [rows] = await pool.execute('SELECT roles_to_assign FROM autoroles_config WHERE guild_id = ? AND is_enabled = 1', [guild.id]).catch(() => [[]]);
    let ids = [];
    try { ids = JSON.parse(rows[0]?.roles_to_assign || '[]'); } catch { /* not a list */ }
    const own = new Set([settings.guestRoleId, ...settings.accessRoleIds]);
    return [].concat(ids).map((id) => guild.roles.cache.get(String(id))).filter((r) => r && !own.has(r.id)).map((r) => r.name);
}

/**
 * An invite link that starts a trial for whoever comes in by it. Discord gives the guest their roles as they join (core/role-invites.js), so
 * nobody has to work out which link they used. uses and hours: 0 = no limit.
 */
export async function createGuestLink(guild, by, { channelId, uses = 0, hours = 0 }) {
    const settings = await trialSettings(guild.id);
    if (!settings) return no('Choose the guest role and save first: the link has to give one.');
    if (!guild.roles.cache.has(settings.guestRoleId)) return no('The guest role is not in the server any more. Choose another one and save first.');
    const channel = guild.channels.cache.get(String(channelId ?? ''));
    if (!channel?.createInvite) return no('Choose the channel the link leads to.');
    const maxUses = within(uses, 0, LIMITS.linkUses, 0);
    const linkHours = within(hours, 0, LIMITS.linkHours, 0), maxAge = linkHours * 3600;
    const roleIds = [settings.guestRoleId, ...settings.accessRoleIds].filter((id) => guild.roles.cache.has(id));
    // The roles may be somebody else's choice, and Discord gives them to members who open the link as well, so to its maker too.
    const actor = await actorIn(guild, by.id);
    const why = roleIds.map((id) => refuseRole(actor, guild.roles.cache.get(id))).find(Boolean);
    if (why) return no(why);
    let invite;
    try {
        invite = await roleInvite(guild, channel, { roleIds, maxAge, maxUses, reason: `Temporary guest access invite created by ${by.username}` });
    } catch (err) {
        if (!(err instanceof InviteProblem)) throw err;
        logger.warn(`[TempAccess] no invite in ${guild.id}: ${err.message}`);
        return no(err.message);
    }
    await trackInvite(guild.id, { code: invite.code, channelId: channel.id, maxUses, maxAge, uses: 0 }, by.id);
    return { ok: true, code: invite.code, url: `https://discord.gg/${invite.code}`, channel, uses: maxUses, hours: linkHours };
}

/**
 * Take a guest link back; guests who are on a trial stay on it. Discord gives the roles of a link itself, so a link has ended only when it
 * is gone there: when Discord does not delete it, it stays in the list and the answer says so.
 * remove: false keeps it as an ordinary invite, which only a link from before (without roles of its own) can become.
 */
export async function stopGuestLink(guild, code, { remove = true } = {}) {
    if (!(await getTrackedInvites(guild.id)).some((l) => l.invite_code === code)) return no('That is not a guest link of this server.');
    let removed = false;
    try {
        if (remove) {
            const invite = (await guild.invites.fetch()).get(code);
            if (invite) { await invite.delete('Guest invite revoked'); removed = true; }
        } else if ((await guild.client.rest.get(Routes.guildInvites(guild.id))).some((i) => i.code === code && i.roles?.length)) {
            return no(`${code} gives the guest role itself, whoever opens it, so it can only be stopped by deleting it.`);
        }
    } catch (err) {
        logger.warn(`[TempAccess] could not stop invite ${code}: ${err.message}`);
        return no(`${code} may still work: Discord did not confirm that it is gone. The bot needs Manage Server for that. Try again, or delete it in Discord under Server Settings, Invites.`);
    }
    await untrackInvite(guild.id, code);
    return { ok: true, removed };
}

/** Everything about trials in this server: the settings, the links, who is on a trial (first to run out first) and how trials ended. */
export async function trialOverview(guild) {
    const [settings, links, [guests], [ended]] = await Promise.all([
        trialSettings(guild.id), getTrackedInvites(guild.id),
        pool.execute("SELECT user_id, source, invite_code, started_at, expires_at FROM temp_access_members WHERE guild_id = ? AND status = 'pending' AND kind = 'trial' ORDER BY expires_at", [guild.id]),
        pool.execute("SELECT status, COUNT(*) AS n FROM temp_access_members WHERE guild_id = ? AND kind = 'trial' GROUP BY status", [guild.id]),
    ]);
    const n = Object.fromEntries(ended.map((r) => [r.status, Number(r.n)]));
    return { settings, links, guests, counts: { now: n.pending ?? 0, stayed: (n.passed ?? 0) + (n.exempt ?? 0), removed: n.kicked ?? 0, left: n.left ?? 0 } };
}

export default { LIMITS, trialSettings, saveTrialSettings, rolesInTheWay, createGuestLink, stopGuestLink, trialOverview };
