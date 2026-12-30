/*
 * "Who pinged me?": a switch on the Logging page, off until a server wants it.
 *
 * Somebody pings a person or a role and the message is gone again; the others get a notification and find nothing. When that
 * happens within the minutes the server chose, the bot says in the same channel who wrote it and whom it pinged. Nobody is
 * pinged a second time, and nothing is stored.
 *
 * It says nothing when
 *   - a moderator or one of our bots took the message away: they had a reason (core/delete-attribution-live.js, which needs View
 *     Audit Log; without it nothing is said). Another bot's removal cannot always be told from the author's own, so the notice
 *     never says who deleted it
 *   - it was sent silently, by a bot, or pinged only its author or bots
 *   - the channel is a ticket, or ordinary members cannot read it (membersCanRead)
 *   - the channel, its category, or a role of the author is on the Logging page's ignore lists
 * The text is shown only where the server switched that on, never for somebody who opted out of message logging, and without
 * secrets. Settings: guild_feature_config 'deleted_pings' (JSON, as core/security-guard-settings.js does).
 */
import { ChannelType, EmbedBuilder, MessageFlags, PermissionFlagsBits as P } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { themeColor } from './guild-theme.js';
import { nameEmbedMentions } from './embed-user-names.js';
import { postProblem } from './protection-alert.js';
import { redactSecrets } from './secret-scan-logic.js';
import { isTicketChannel } from './ticket-channels.js';

const KEY = 'deleted_pings';
/** The bot keeps who a message pinged as long as it keeps the message: 30 minutes (the clients' message cache). */
export const MAX_MINUTES = 30;
export const DEFAULTS = Object.freeze({ enabled: false, minutes: 5, showText: false, roleId: null });
const TEXT_MAX = 500;
const QUIET_MS = 30_000;
const lastSaid = new Map();   // channel:author -> when. Posting and deleting over and over makes one notice, not twenty.

/** Stored JSON or a request -> settings; anything that makes no sense takes the default. Pure. */
export function settingsFrom(v) {
    const minutes = Number(v?.minutes);
    return {
        enabled: v?.enabled === true,
        minutes: Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_MINUTES ? minutes : DEFAULTS.minutes,
        showText: v?.showText === true,
        roleId: /^\d{17,20}$/.test(String(v?.roleId ?? '')) ? String(v.roleId) : null,
    };
}

export async function getSettings(guildId) {
    const [rows] = await pool.execute('SELECT config FROM guild_feature_config WHERE guild_id = ? AND feature_key = ?', [String(guildId), KEY]);
    const raw = rows[0]?.config;
    try { return settingsFrom(typeof raw === 'string' ? JSON.parse(raw) : raw); } catch { return { ...DEFAULTS }; }
}

export async function saveSettings(guildId, patch, by = null) {
    const next = settingsFrom({ ...await getSettings(guildId), ...patch });
    await pool.execute(
        `INSERT INTO guild_feature_config (guild_id, feature_key, config, updated_by) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE config = VALUES(config), updated_by = VALUES(updated_by)`,
        [String(guildId), KEY, JSON.stringify(next), by ? String(by).slice(0, 20) : null]);
    return next;
}

/** Whom a message really pinged: { users, roles, everyone }, or null for nobody but its author or bots. */
export function pingsOf(message) {
    if (message.flags?.has?.(MessageFlags.SuppressNotifications)) return null;   // "@silent" notifies nobody
    const { mentions, author, member, channel } = message;
    const users = [...(mentions?.users?.values?.() ?? [])].filter((u) => !u.bot && u.id !== author?.id);
    // A role that not everybody may ping is only text in a message from somebody without that right.
    const mayPingAll = !!(member && channel?.permissionsFor?.(member)?.has(P.MentionEveryone));
    const roles = [...(mentions?.roles?.values?.() ?? [])].filter((r) => r.mentionable || mayPingAll);
    const everyone = !!mentions?.everyone;
    return users.length || roles.length || everyone ? { users, roles, everyone } : null;
}

/** Can ordinary members read this channel: everybody, or whoever has one of the roles members get here? */
export function membersCanRead(channel, roleIds) {
    if (channel.type === ChannelType.PrivateThread) return false;
    const place = channel.isThread?.() ? channel.parent : channel;
    const { roles } = channel.guild;
    return [roles.everyone, ...roleIds.map((id) => roles.cache.get(id))].some((role) => role && place?.permissionsFor?.(role)?.has(P.ViewChannel));
}

/** The roles members get here: from verification, from auto roles, and the one named on the page. */
async function memberRoles(guildId, settings) {
    const [[verify]] = await pool.execute('SELECT verified_role_id FROM verify_config WHERE guild_id = ? AND enabled = 1', [guildId]);
    const { getAutoroleConfig } = await import('./autoroles.js');
    const auto = await getAutoroleConfig(guildId);
    return [verify?.verified_role_id, settings.roleId, ...(auto.enabled ? auto.roles : []), auto.legacyRoleId].filter(Boolean).map(String);
}

const list = (parts) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0]);
function whom({ users, roles, everyone }) {
    const all = [...(everyone ? ['everyone'] : []), ...roles.map((r) => `<@&${r.id}>`), ...users.map((u) => `<@${u.id}>`)];
    return list(all.length > 8 ? [...all.slice(0, 7), `${all.length - 7} more`] : all);
}
const later = (ms) => {
    const s = Math.max(1, Math.round(ms / 1000));
    const [n, unit] = s < 90 ? [s, 'second'] : [Math.round(s / 60), 'minute'];
    return `${n} ${unit}${n === 1 ? '' : 's'} later`;
};

/** The message's words as plain text nothing in it can be pressed or pinged from, or '' when there are none. */
function quoted(message) {
    const text = String(redactSecrets(message.cleanContent ?? message.content ?? '') || '').replace(/```/g, "'''").trim();
    if (!text) return '';
    return `\`\`\`\n${text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX - 1)}…` : text}\n\`\`\``;
}

/**
 * A message was deleted (events/messageDelete.js, after the delete log found out who did it). Never throws.
 * @param {import('discord.js').Message} message  as the bot remembers it
 * @param {{ source?:string, optedOut?:boolean, deletedAt?:number }} deletion  source: 'author' | 'moderator' | 'bot' | 'unknown'
 * @returns {Promise<boolean>} true when the channel was told
 */
export async function onMessageDeleted(message, { source, optedOut = false, deletedAt = Date.now() } = {}) {
    try {
        const { guild, author, channel } = message;
        const after = deletedAt - message.createdTimestamp;
        if (source !== 'author' || !guild || !author || author.bot || message.webhookId || after > MAX_MINUTES * 60_000) return false;
        const pinged = pingsOf(message);
        if (!pinged) return false;
        const settings = await getSettings(guild.id);
        if (!settings.enabled || after > settings.minutes * 60_000) return false;

        const key = `${channel.id}:${author.id}`;
        const now = Date.now();
        if (now - (lastSaid.get(key) ?? 0) < QUIET_MS) return false;
        const { isLogSubjectIgnored } = await import('./log-manager.js');
        if (await isTicketChannel(channel) || await isLogSubjectIgnored(guild, 'messageDelete', { channel, member: message.member, userId: author.id })) return false;
        if (postProblem(guild, channel) || !membersCanRead(channel, await memberRoles(guild.id, settings))) return false;
        lastSaid.set(key, now);
        if (lastSaid.size > 2000) for (const [k, at] of lastSaid) if (now - at >= QUIET_MS) lastSaid.delete(k);

        const embed = new EmbedBuilder().setColor(themeColor(guild.id, 'warning')).setTitle('Deleted ping')
            .setDescription(`<@${author.id}> pinged ${whom(pinged)} here. The message was deleted ${later(after)}.`);
        const text = settings.showText && !optedOut ? quoted(message) : '';
        if (text) embed.addFields({ name: 'It said', value: text });
        await nameEmbedMentions(embed, guild);
        await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
        return true;
    } catch (err) {
        logger.warn(`[DeletedPings] nothing said in ${message?.guild?.id}: ${err.message}`);
        return false;
    }
}

export default { getSettings, saveSettings, settingsFrom, onMessageDeleted, pingsOf, membersCanRead };
