/*
 * Every change of anti-nuke is said in the server (29 December 2026).
 *
 * Anti-nuke is there for a staff account gone bad, and that account could switch it off, raise its limits or put itself on the
 * trusted list without a trace in Discord. Whatever changes it (the /protection antinuke commands, the Security page, the switch in
 * the feature catalog, the setup wizard, a takeover) says so here: what changed, who did it and where. It goes to the same two
 * places as an anti-nuke alert, the server log (automod events) and the anti-nuke alert channel. Nobody gets a DM.
 *
 *   const before = await antiNukeRow(guildId);   …save…   await logAntiNukeChange(guild, before, { by, where });
 *   await setTrusted(guild, user, true, { by, where });     the trusted list (anti_nuke_whitelist)
 *   await enableAntiNuke(guildId, { by, where });          on, with the limits and response from the column defaults
 */
import { EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { getProtectedOwnerId } from '../utils/owner-protection.js';
import { publishInvalidate } from './cache-bus.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { themeColor } from './guild-theme.js';
import { effectiveConfig, thresholdsFrom } from './anti-nuke-logic.js';
import { normaliseNukeAction } from './anti-nuke-action.js';
import { changeLine } from './setting-changes.js';

/** The words of the Security page. */
const LIMITS = [['channelDeletes', 'Channel deletions'], ['roleDeletes', 'Role deletions'], ['bans', 'Bans and kicks'],
    ['webhookCreates', 'Webhooks created'], ['messageDeletes', 'Messages deleted'], ['channelCreates', 'Channels created'], ['roleCreates', 'Roles created']];
const RESPONSE = { strip: 'remove their dangerous roles', kick: 'kick them', ban: 'ban them', alert: 'only alert' };

/** The server's row, or null when it never saved any. */
export async function antiNukeRow(guildId) {
    const [rows] = await pool.execute('SELECT * FROM anti_nuke_config WHERE guild_id = ?', [guildId]);
    return rows[0] || null;
}

/**
 * What is different between two states of anti_nuke_config, one line each, in the words of the Security page. Pure.
 * @returns {string[]} [] when nothing that matters changed
 */
export function antiNukeChanges(before, after) {
    const a = before || {};
    const b = after || {};
    const lines = [];
    const onOff = (v) => (Number(v) ? 'on' : 'off');
    const say = (label, from, to) => { if (from !== to) lines.push(changeLine(label, from, to)); };
    say('Anti-nuke', onOff(a.enabled), onOff(b.enabled));
    const [from, to] = [thresholdsFrom(a), thresholdsFrom(b)];
    for (const [key, label] of LIMITS) say(label, `${from[key]} or more`, `${to[key]} or more`);
    say('Response', RESPONSE[normaliseNukeAction(a.action_on_trigger ?? 'strip')], RESPONSE[normaliseNukeAction(b.action_on_trigger ?? 'strip')]);
    const creations = (row) => (row.create_action === 'alert' ? 'only alert' : 'the same response');
    say('When channels or roles are created in bulk', creations(a), creations(b));
    const channel = (id) => (id ? `<#${id}>` : 'none');
    say('Alert channel', channel(a.alert_channel_id), channel(b.alert_channel_id));
    say('Also lock down the server', onOff(a.lockdown_on_trigger), onOff(b.lockdown_on_trigger));
    say('DM the server owner', onOff(a.notify_owner ?? 1), onOff(b.notify_owner ?? 1));
    return lines;
}

/** The server log and the anti-nuke alert channel, once when they are the same channel. */
async function tell(guild, alertChannelId, { title, description, fields }) {
    await logFeatureEvent(() => (guild), 'automod.antiNukeSettings', () => ({ title, description, fields, avoidChannelIds: [alertChannelId] }));
    const channel = alertChannelId ? await guild.channels.fetch(alertChannelId).catch(() => null) : null;
    if (!channel?.send) return;
    const embed = new EmbedBuilder().setColor(themeColor(guild.id, 'warning')).setTitle(title).setDescription(description).setTimestamp()
        .addFields(fields.map(([name, value]) => ({ name, value, inline: true })));
    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
}

const guildOf = (guild) => (typeof guild === 'object' ? guild : global.botManager?.getClientForGuild?.(guild)?.guilds?.cache?.get(guild)) || null;

/**
 * Compare with how it was before the save and say what is different. Never throws: a failed post must not undo a save.
 * @param {import('discord.js').Guild|string} guildOrId
 * @param {object|null} before   antiNukeRow() from before the change
 * @param {{ by: any, where: string }} who   by: the person (or id); where: 'Command', 'Dashboard', …
 */
export async function logAntiNukeChange(guildOrId, before, { by, where }) {
    try {
        const guild = guildOf(guildOrId);
        if (!guild) return;
        // A server owned by the bot owner is protected without a row (core/anti-nuke-logic.js effectiveConfig).
        const real = (row) => effectiveConfig(row, { ownerId: guild.ownerId, botOwnerId: getProtectedOwnerId() });
        const after = await antiNukeRow(guild.id);
        const lines = antiNukeChanges(real(before), real(after));
        if (!lines.length) return;
        const switched = lines[0].startsWith('Anti-nuke: ') ? lines[0].split(', now ')[1] : null;
        // The channel from before the change: pointing the alerts somewhere else must not hide that it was done.
        await tell(guild, before?.alert_channel_id || after?.alert_channel_id || null, {
            title: switched ? `Anti-nuke switched ${switched}` : 'Anti-nuke settings changed',
            description: lines.join('\n'),
            fields: [['By', userLabel(by)], ['Where', where]],
        });
    } catch (err) {
        logger.warn(`[AntiNuke] change not logged: ${err.message}`);
    }
}

/** Whom anti-nuke never counts, and since when. */
export async function trustedUsers(guildId) {
    const [rows] = await pool.execute('SELECT user_id, added_at FROM anti_nuke_whitelist WHERE guild_id = ? ORDER BY added_at, user_id', [guildId]);
    return rows;
}

/**
 * Put somebody on the trusted list, or take them off; /protection antinuke whitelist and the dashboard. It counts at once in every
 * process, and it is said in the server.
 * @returns {Promise<boolean>} whether that changed anything
 */
export async function setTrusted(guild, user, on, { by, where }) {
    const [res] = await pool.execute(on ? 'INSERT IGNORE INTO anti_nuke_whitelist (guild_id, user_id) VALUES (?, ?)'
        : 'DELETE FROM anti_nuke_whitelist WHERE guild_id = ? AND user_id = ?', [guild.id, user.id]);
    // The bot's own manager tells the other processes too; a dashboard process has no manager and only tells them.
    const manager = guild.client?.antiNukeManager;
    if (manager?.invalidateWhitelistCache) manager.invalidateWhitelistCache(guild.id, user.id);
    else publishInvalidate('core/anti-nuke-manager.js#invalidateWhitelistCache', [guild.id, user.id]);
    if (!res.affectedRows) return false;
    logger.info(`[AntiNuke] ${on ? 'Added to' : 'Taken off'} the trusted list`, { guildId: guild.id, userId: user.id, where });
    void logAntiNukeTrust(guild, user, on, { by, where });
    return true;
}

/** Somebody was put on the anti-nuke trusted list, or taken off it. Never throws. */
async function logAntiNukeTrust(guild, user, added, { by, where }) {
    try {
        await tell(guild, (await antiNukeRow(guild.id))?.alert_channel_id || null, {
            title: added ? 'Added to the anti-nuke trusted list' : 'Taken off the anti-nuke trusted list',
            description: added ? 'Anti-nuke no longer counts what they delete, ban or kick.' : 'Anti-nuke counts what they do again.',
            fields: [['Who', userLabel(user)], ['By', userLabel(by)], ['Where', where]],
        });
    } catch (err) {
        logger.warn(`[AntiNuke] trusted list change not logged: ${err.message}`);
    }
}

/**
 * Switch anti-nuke on; a new row takes its limits and response from the column defaults, an existing one keeps its own.
 * `set`: columns to set with it (core/basics.js: the mild response and an alert channel).
 */
export async function enableAntiNuke(guildOrId, { by = null, where, set = {} }) {
    const guildId = typeof guildOrId === 'object' ? guildOrId.id : guildOrId;
    const before = await antiNukeRow(guildId);
    const cols = Object.keys(set);
    await pool.execute(
        `INSERT INTO anti_nuke_config (guild_id, enabled${cols.map((c) => `, ${c}`).join('')}) VALUES (?, 1${', ?'.repeat(cols.length)})
         ON DUPLICATE KEY UPDATE enabled = 1${cols.map((c) => `, ${c} = VALUES(${c})`).join('')}`, [guildId, ...cols.map((c) => set[c])]);
    global.botManager?.getClientForGuild?.(guildId)?.antiNukeManager?.invalidateConfigCache?.(guildId);
    await logAntiNukeChange(guildOrId, before, { by, where });
}

export default { antiNukeRow, antiNukeChanges, logAntiNukeChange, trustedUsers, setTrusted, enableAntiNuke };
