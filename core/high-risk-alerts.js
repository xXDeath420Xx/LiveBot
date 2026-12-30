/*
 * High-risk change alerts (2026-11-22): priority alert cards in the server's log channel, routed like every other log
 * (sendLogEmbed: the category's channel, only when the server has that category on).
 *
 *   someone gains Administrator through a role     MemberRoleUpdate audit entry   memberUpdate.adminGranted
 *   a role is edited to include Administrator       RoleUpdate audit entry         roleUpdate
 *   a webhook is created (not by one of our bots)   WebhookCreate                  webhookUpdate.created (existing log)
 *   a bot is added                                  BotAdd                         integrationUpdate (existing log)
 *
 * The audit-log entry is the source (events/guildAuditLogEntryCreate.js), so the card names who did it. The webhook and
 * bot cards are the existing logs drawn as priority cards (events/guildAuditLogEntryCreate.js uses priorityEmbed);
 * the Administrator cards are new. Setting: guild_feature_config security_guard.high_risk_alerts (on by default);
 * off, the webhook and bot logs go back to their plain style and the Administrator cards are not posted.
 */
import { EmbedBuilder } from 'discord.js';
import logger from '../utils/logger.js';
import { sendLogEmbed } from './log-manager.js';
import { themeColor } from './guild-theme.js';
import { getGuardSettings } from './security-guard-settings.js';
import { everyone, holdersOf } from './all-members.js';

export const ADMINISTRATOR = 1n << 3n;
const AUDIT_MEMBER_ROLE_UPDATE = 25;
const AUDIT_ROLE_UPDATE = 31;

const big = (v) => {
    try { return BigInt(v ?? 0); } catch { return 0n; }
};
const hasAdmin = (bits) => (big(bits) & ADMINISTRATOR) === ADMINISTRATOR;

/** Role ids added by a MemberRoleUpdate entry's changes. Pure. */
export function addedRoleIds(changes) {
    const add = (changes || []).find((c) => c?.key === '$add');
    return (Array.isArray(add?.new) ? add.new : []).map((r) => String(r?.id ?? r)).filter((id) => /^\d{15,25}$/.test(id));
}

/**
 * Did this role grant give the member Administrator they did not have? Pure.
 * @param {{ addedIds:string[], roleBits:(id:string)=>bigint|string|number|null, memberRoleIds:string[], isOwner?:boolean }} p
 * @returns {string[]} the added roles that carry Administrator (empty when nothing new was granted)
 */
export function adminGrant({ addedIds, roleBits, memberRoleIds = [], isOwner = false }) {
    if (isOwner) return [];
    const granting = addedIds.filter((id) => hasAdmin(roleBits(id)));
    if (!granting.length) return [];
    const added = new Set(addedIds);
    const already = memberRoleIds.some((id) => !added.has(id) && hasAdmin(roleBits(id)));
    return already ? [] : granting;
}

/** Did a RoleUpdate entry turn Administrator on? Pure. */
export function roleGainedAdmin(changes) {
    const p = (changes || []).find((c) => c?.key === 'permissions');
    return !!p && hasAdmin(p.new) && !hasAdmin(p.old);
}

/** A priority alert card. `level`: 'danger' (default) or 'warning'. */
export function priorityEmbed(guild, { title, description, fields = [], level = 'danger' }) {
    const embed = new EmbedBuilder()
        .setColor(themeColor(guild?.id, level === 'warning' ? 'warning' : 'danger'))
        .setTitle(`⚠️ Priority: ${title}`.slice(0, 256))
        .setTimestamp()
        .setFooter({ text: 'High-risk change' });
    if (description) embed.setDescription(String(description).slice(0, 4000));
    const clean = fields.filter((f) => f && f[1] !== null && f[1] !== undefined && f[1] !== '')
        .map(([name, value, inline = true]) => ({ name, value: String(value).slice(0, 1024), inline }));
    if (clean.length) embed.addFields(clean.slice(0, 25));
    return embed;
}

const who = (u) => (u ? `<@${u.id}> (${u.tag || u.username || u.id})` : 'Unknown');

/** Whether this server wants priority cards (default yes). */
export async function highRiskOn(guildId) {
    try { return (await getGuardSettings(guildId)).high_risk_alerts !== false; } catch { return true; }
}

async function onMemberRoleUpdate(entry, guild) {
    const addedIds = addedRoleIds(entry.changes);
    if (!addedIds.length) return false;
    const targetId = entry.targetId || entry.target?.id;
    if (!targetId) return false;
    const member = guild.members.cache.get(targetId) || await guild.members.fetch(targetId).catch(() => null);
    const roleBits = (id) => guild.roles.cache.get(id)?.permissions?.bitfield ?? null;
    const granting = adminGrant({
        addedIds, roleBits, memberRoleIds: member ? [...member.roles.cache.keys()] : addedIds, isOwner: targetId === guild.ownerId,
    });
    if (!granting.length) return false;
    if (!(await highRiskOn(guild.id))) return false;
    const embed = priorityEmbed(guild, {
        title: 'Administrator granted',
        description: `${member ? `<@${targetId}>` : `User ${targetId}`} now has **Administrator** through ${granting.map((id) => `<@&${id}>`).join(', ')}. Administrator overrides every permission and channel lock.`,
        fields: [
            ['Member', member ? who(member.user) : targetId],
            ['Given by', who(entry.executor)],
            ['Role', granting.map((id) => `<@&${id}> (${guild.roles.cache.get(id)?.name || id})`).join('\n')],
            ['Reason', entry.reason || null, false],
        ],
    });
    await sendLogEmbed(guild, 'memberUpdate', embed, 'memberUpdate.adminGranted');
    logger.warn(`[HighRisk] Administrator granted in ${guild.id} to ${targetId} by ${entry.executor?.id ?? 'unknown'} (roles ${granting.join(',')})`, { category: 'highRisk', guildId: guild.id });
    return true;
}

async function onRoleUpdate(entry, guild) {
    if (!roleGainedAdmin(entry.changes)) return false;
    if (!(await highRiskOn(guild.id))) return false;
    const roleId = entry.targetId || entry.target?.id;
    const role = roleId ? guild.roles.cache.get(roleId) : null;
    const { members, complete } = role ? await everyone(guild, { timeMs: 10_000, freshMs: 10 * 60_000 }) : { complete: true };
    const holders = role ? holdersOf(members, role.id).length : 0;
    const embed = priorityEmbed(guild, {
        title: 'Role given Administrator',
        description: `${role ? `<@&${role.id}>` : `Role ${roleId}`} was edited to include **Administrator**. Everyone with it can now do anything in the server.`,
        fields: [
            ['Role', role ? `${role.name} (${role.id})` : roleId],
            ['Members with it', role ? `${complete ? '' : 'at least '}${holders}` : null],
            ['Edited by', who(entry.executor)],
            ['Reason', entry.reason || null, false],
        ],
    });
    await sendLogEmbed(guild, 'roleUpdate', embed);
    logger.warn(`[HighRisk] Role ${roleId} given Administrator in ${guild.id} by ${entry.executor?.id ?? 'unknown'}`, { category: 'highRisk', guildId: guild.id });
    return true;
}

/** Audit-log entry -> a priority card when it is one of the Administrator changes. Never throws. */
export async function handleAuditEntry(entry, guild) {
    try {
        if (entry?.action === AUDIT_MEMBER_ROLE_UPDATE) return await onMemberRoleUpdate(entry, guild);
        if (entry?.action === AUDIT_ROLE_UPDATE) return await onRoleUpdate(entry, guild);
    } catch (err) {
        logger.warn(`[HighRisk] alert failed in ${guild?.id}: ${err.message}`);
    }
    return false;
}

export default { handleAuditEntry, priorityEmbed, adminGrant, addedRoleIds, roleGainedAdmin, highRiskOn };
