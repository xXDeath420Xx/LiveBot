/*
 * "Turn on the basics": raid detection, anti-nuke, phishing links and self-bot detection in one go, with a channel for their alerts.
 * One button on a server's overview and on Protection settings (partials/manage/_basics.ejs, /api/guilds/:id/basics) and one choice
 * in /setup. Nothing here runs by itself.
 *
 *   basicsPlan(guild)                         what is off, what it would do with which settings, what is in the way; changes nothing
 *   turnOnBasics(guild, { by, where, ... })   switches on what is off and says what it did
 *   undoBasics(guild, change, { by })         puts that back (Recent changes, dashboard/routes/api/features/changes.js)
 *
 * What is on already is left alone, with its settings and channels. What is off gets the mildest useful response (`mild`): an alert,
 * a deleted message, powerful roles taken away; never a kick or a ban. Its limits are the server's own when it was used before, else
 * `fresh`: what its page starts with, and for anti-nuke numbers a person does not reach by hand. A protection the bot could not carry out stays off and the missing permission is named,
 * by the list the daily permission check uses (core/perm-drift-logic.js), so nothing switched on here is called broken tomorrow.
 *
 * Alerts go where every protection's go when no channel is chosen (core/protection-alert.js): the mod log, else the server log. A
 * server with neither picks a channel, or has a private #mod-log made; that becomes its mod log.
 */
import { ChannelType, EmbedBuilder, PermissionFlagsBits as P } from 'discord.js';
import pool from '../utils/db.js';
import configCache from '../utils/configCache.js';
import logger from '../utils/logger.js';
import { dangerousIn, thresholdsFrom } from './anti-nuke-logic.js';
import { enableAntiNuke, logAntiNukeChange } from './anti-nuke-settings.js';
import { recordChange } from './dashboard-changes.js';
import { logFeatureEvent, userLabel } from './feature-log.js';
import { themeColor } from './guild-theme.js';
import { privateOverwrites } from './logs-setup-plan.js';
import { CHANNEL_PERMS, PROTECTION_PERMS } from './perm-drift-logic.js';
import { permissionName } from './bot-permissions.js';
import { pictureBanOn } from './message-threat-logic.js';
import { alertChannel, namedLogChannel } from './protection-alert.js';
import { PROTECTION_GRID } from './security-overview-logic.js';
import { enable, findCategory } from './takeover-catalogue.js';
import { rowIsOn, tableOf } from './feature-setup.js';

const listed = (words) => (words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words.join(''));
const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

/**
 * The four, by their key in the security grid (which has the label and the page). `does` words the settings it will run with;
 * `except` what it does beyond that, with the setting that switches it off.
 */
export const BASICS = Object.freeze([
    {
        key: 'raid', setup: 'raid', perms: PROTECTION_PERMS.raid,
        fresh: { join_threshold: 10, join_timeframe_seconds: 30, new_account_age_hours: 24, new_account_ratio: 0.7 },
        mild: { action: 'alert', purge_messages: 0 },
        does: (c) => `When ${c.join_threshold} people join within ${c.join_timeframe_seconds} seconds and at least ${Math.round(c.new_account_ratio * 100)}% of the accounts are less than ${c.new_account_age_hours} hours old, your moderators get an alert with buttons to kick or ban them. The bot removes nobody by itself.`,
    },
    {
        key: 'antiNuke', setup: 'anti_nuke', perms: PROTECTION_PERMS.antiNuke.strip,
        // Ten of the same within five minutes: a stolen account is there in seconds, a moderator cleaning up after a raid is not. The
        // page starts at three, which is three bans by hand. Messages stay at the page's 100: they are counted one by one.
        fresh: { max_channel_deletes: 10, max_role_deletes: 10, max_kick_bans: 10, max_webhook_creates: 10 },
        mild: { action_on_trigger: 'strip', lockdown_on_trigger: 0 },
        newRow: { create_action: 'same' },   // what the database fills in for a server that never used it (migration 651)
        does: (c, above = []) => {
            const n = thresholdsFrom(c);
            const names = [...above.slice(0, 3).map((r) => `@${r.name}`), ...(above.length > 3 ? [`${above.length - 3} more`] : [])];
            const built = `${many(n.channelCreates, 'channel')} or ${many(n.roleCreates, 'role')}`;
            const stops = c.create_action === 'same';   // else it only alerts about those: a server that had anti-nuke before it counted them
            return `When somebody deletes ${many(n.channelDeletes, 'channel')}, ${many(n.roleDeletes, 'role')} or ${many(n.messageDeletes, 'message')}, bans or kicks ${many(n.bans, 'person', 'people')}, or makes ${many(n.webhookCreates, 'webhook')}${stops ? `, ${built}` : ''} within 5 minutes, the bot takes away their roles with powerful permissions${Number(c.notify_owner ?? 1) ? ' and messages the server owner' : ''}.`
                + (stops ? '' : ` When somebody makes ${built} in that time, you only get an alert.`)
                + (above.length ? ` It cannot take away ${listed(names)}, because the bot's own role is lower. Drag the bot's role above ${above.length === 1 ? 'it' : 'them'} in Server Settings, Roles.` : '');
        },
    },
    {
        key: 'phishing', setup: 'phishing', perms: PROTECTION_PERMS.phishing,
        mild: { action: 'delete' },
        does: () => 'Messages with a link to a known scam site are deleted and your moderators are told. The sender is not punished.',
        // The picture rule bans whatever the action for links is (core/image-blocklist.js).
        except: (c) => (pictureBanOn(c) ? {
            text: 'One exception: somebody who posts known scam pictures in three channels within two hours is banned. You can switch that off:',
            name: 'Ban for scam pictures', page: 'phishing', field: 'cfk-phish-picture-ban',
        } : null),
    },
    {
        key: 'selfbot', setup: 'selfbot', perms: PROTECTION_PERMS.selfbot,
        mild: { action: 'alert', purge_messages: 0 },
        does: () => 'When an account writes faster than a person can, your moderators get an alert with buttons to kick or ban it. The bot removes nobody by itself.',
    },
// `setup` names its entry in the one table (core/feature-setup.js): the table it is kept in and the column that says it is on.
].map((b) => { const { label, page } = PROTECTION_GRID.find((g) => g.key === b.key); return Object.freeze({ ...b, table: tableOf(b.setup), label, page }); }));

/** "raid detection, anti-nuke and phishing links" */
export const namesOf = (list) => listed(list.map((b) => b.label.toLowerCase()));
/** Why a protection stays off, and what to do about it. */
export const needsText = (missing) => `The bot's role needs ${listed(missing)}. Give it that in Server Settings, Roles, then try again.`;

const rowsOf = async (guildId) => new Map(await Promise.all(BASICS.map(async (b) => {
    const [rows] = await pool.execute(`SELECT * FROM ${b.table} WHERE guild_id = ?`, [guildId]);
    return [b.key, rows[0] || null];
})));
const isOn = (b, row) => rowIsOn(b.setup, row);
/** The starting limits this server has no value for: all of them when it never used the protection. */
const startAt = (b, row) => Object.fromEntries(Object.entries(b.fresh || {}).filter(([col]) => row?.[col] == null));

async function botIn(guild) {
    // silent: not known is treated as not there, and that stops the work with nothing changed.
    const me = guild.members.me ?? await guild.members.fetchMe?.().catch(() => null);
    if (!me) throw new Error('the bot is not in this server right now');
    return me;
}
/** Roles with powerful permissions that sit above the bot's own: Discord does not let it take those away. */
const outOfReach = (guild, me) => [...guild.roles.cache.values()].filter((r) => r.id !== guild.id && !r.managed && r.position >= me.roles.highest.position && dangerousIn(r.permissions.bitfield).length)
    .sort((a, b) => b.position - a.position);
/**
 * Permissions that a channel can give or take on its own. The rest (kick, ban, manage roles, the audit log,
 * timeouts) are the server's to give and are read from the bot's roles.
 */
const CHANNEL_BOUND = new Set(['ManageMessages']);
/** Does the bot have it in any text channel it can see, as that channel's own permissions leave it. */
const inSomeChannel = (guild, me, name) => [...(guild?.channels?.cache?.values?.() ?? [])].some((c) => {
    if (c.type !== ChannelType.GuildText) return false;
    const eff = c.permissionsFor?.(me);
    return !!eff?.has(P.ViewChannel) && eff.has(P[name]);
});
/**
 * What the bot lacks for one of the four. A server-wide permission is read from its roles. One that is bound
 * to channels counts as there when the roles give it, or when a channel gives it where the roles do not: the
 * rule then works in the channels that allow it, which is how such a server is set up on purpose.
 */
const missingFor = (b, me, guild) => b.perms
    .filter((name) => !me.permissions.has(P[name]) && !(CHANNEL_BOUND.has(name) && inSomeChannel(guild, me, name)))
    .map((name) => permissionName(name));

/** The Discord permissions the bot lacks for one of the four (by its key here): [] when it has them all. */
export async function missingForBasic(guild, key) {
    const b = BASICS.find((x) => x.key === key);
    return b ? missingFor(b, await botIn(guild), guild) : [];
}

const canLogIn = (channel, me) => channel?.type === ChannelType.GuildText && CHANNEL_PERMS.every((name) => channel.permissionsFor(me)?.has(P[name]));
// What /manage logs-setup asks for as well.
const canMakeChannel = (me) => me.permissions.has(P.ManageChannels) && me.permissions.has(P.ManageRoles);

/**
 * @param {import('discord.js').Guild} guild
 * @returns {Promise<{ items: Array<{ key, label, page, on, does?, except?, missing? }>, off: number, ready: number,
 *     log: { id, name }|null, channels: Array<{ id, name, open }>, suggested: string|null, canCreate: boolean }>}
 *     except: { text, name, page, field }, a rule with a switch of its own. missing: Discord permissions the bot lacks for it.
 *     ready: off, and nothing in the way.
 *     log: where alerts go already; else `channels` to pick from (open: @everyone can read it) and whether the bot can make one.
 */
export async function basicsPlan(guild) {
    const me = await botIn(guild);
    const rows = await rowsOf(guild.id);
    const items = BASICS.map((b) => {
        const row = rows.get(b.key);
        const base = { key: b.key, label: b.label, page: b.page, on: isOn(b, row) };
        if (base.on) return base;
        const run = { ...(row ?? b.newRow), ...startAt(b, row), ...b.mild };
        return { ...base, does: b.does(run, b.key === 'antiNuke' ? outOfReach(guild, me) : []), except: b.except?.(run) || undefined, missing: missingFor(b, me, guild) };
    });
    const off = items.filter((i) => !i.on);
    const log = await alertChannel(guild);
    const channels = log ? [] : [...guild.channels.cache.values()].filter((c) => canLogIn(c, me))
        .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0))
        .map((c) => ({ id: c.id, name: c.name, open: !!c.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel) }));
    const named = log ? null : namedLogChannel(guild)?.id;
    return {
        items, off: off.length, ready: off.filter((i) => !i.missing.length).length,
        log: log ? { id: log.id, name: log.name } : null,
        channels, suggested: channels.some((c) => c.id === named) ? named : null, canCreate: !log && canMakeChannel(me),
    };
}

/** Said in the log channel, and in the server log when that is another channel. */
async function tell(guild, channel, { title, lines, by, where }) {
    const embed = new EmbedBuilder().setColor(themeColor(guild.id, 'primary')).setTitle(title).setDescription(lines.join('\n').slice(0, 4000))
        .addFields({ name: 'By', value: userLabel(by), inline: true }, { name: 'Where', value: where, inline: true }).setTimestamp();
    await channel?.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch((err) => logger.warn(`[Basics] log channel of ${guild.id}: ${err.message}`));
    void logFeatureEvent(() => (guild), 'system.setupApplied', () => ({
        title, description: lines.join('\n'), fields: [['By', userLabel(by)], ['Where', where]], avoidChannelIds: [channel?.id],
    }));
}

/**
 * Switch on what is off.
 * @param {import('discord.js').Guild} guild
 * @param {{ by: object, where: string, channelId?: string|null, createChannel?: boolean }} opts
 *     by: the person. where: 'Dashboard' or '/setup'. channelId / createChannel: only looked at when the server has no log channel.
 * @returns {Promise<{ ok: false, error: string } | { ok: true, on: string[], stayed: Array<{ label, why }>,
 *     log: { id, name, made: boolean }|null, changeId: number|null }>}   ok: false = nothing was changed
 */
export function turnOnBasics(guild, opts) {
    // One at a time for a server. A second press while the first is still at work waited for nothing and made
    // a second #mod-log; now it runs after the first and finds the channel, and the four switched on.
    const id = String(guild.id);
    // silent: the press before this one told its own caller about its error; this one only waits for it to end.
    const run = (turning.get(id) ?? Promise.resolve()).catch(() => {}).then(() => turnOn(guild, opts));
    turning.set(id, run);
    // silent: the caller has the same promise and its error; this only clears the place in the line.
    run.catch(() => {}).finally(() => { if (turning.get(id) === run) turning.delete(id); });
    return run;
}
const turning = new Map();
const MOD_LOG_TOPIC = 'What the bot and your moderators did. Only staff can see this channel.';

async function turnOn(guild, { by = null, where, channelId = null, createChannel = false }) {
    const me = await botIn(guild);
    const rows = await rowsOf(guild.id);
    const off = BASICS.filter((b) => !isOn(b, rows.get(b.key)));
    if (!off.length) return { ok: true, on: [], stayed: [], log: null, changeId: null };
    const stayed = off.map((b) => ({ b, missing: missingFor(b, me, guild) })).filter((x) => x.missing.length)
        .map(({ b, missing }) => ({ key: b.key, label: b.label, why: needsText(missing) }));
    const ready = off.filter((b) => !stayed.some((s) => s.key === b.key));
    if (!ready.length) return { ok: false, error: `Nothing was switched on. ${stayed.map((s) => `${s.label}: ${s.why}`).join(' ')}` };

    // The channel first: without one, two of the four would act on nobody and tell nobody.
    let log = await alertChannel(guild);
    let made = false;
    const before = {};
    const after = {};
    if (!log) {
        if (createChannel) {
            if (!canMakeChannel(me)) return { ok: false, error: 'The bot needs Manage Channels and Manage Roles to make a private channel. Pick an existing one instead.' };
            // The one this made before, when a press got as far as the channel and no further (or came from
            // another process at the same moment): used again, not made a second time.
            log = [...guild.channels.cache.values()].find((c) => c.name === 'mod-log' && c.topic === MOD_LOG_TOPIC && canLogIn(c, me)) ?? null;
            if (!log) {
                log = await guild.channels.create({
                    name: 'mod-log', type: ChannelType.GuildText, parent: findCategory(guild, 'staff')?.id,
                    topic: MOD_LOG_TOPIC,
                    permissionOverwrites: privateOverwrites(guild), reason: 'Turn on the basics: a private channel for the alerts',
                }).catch((err) => { logger.warn(`[Basics] could not make a channel in ${guild.id}: ${err.message}`); return null; });
                if (!log) return { ok: false, error: 'Discord did not let the bot make the channel. Nothing was changed. Pick an existing channel instead.' };
                made = true;
            }
        } else {
            log = guild.channels.cache.get(String(channelId || '')) ?? null;
            if (!canLogIn(log, me)) {
                return { ok: false, error: log ? `The bot cannot write in #${log.name}. Pick another channel, or allow it ${listed(CHANNEL_PERMS.map((n) => permissionName(n)))} there.` : 'Pick a channel for the alerts first.' };
            }
        }
        const [[mod]] = await pool.execute('SELECT mod_log_channel_id FROM moderation_config WHERE guild_id = ?', [guild.id]);
        await pool.execute(
            `INSERT INTO moderation_config (guild_id, mod_log_channel_id) VALUES (?, ?)
             ON DUPLICATE KEY UPDATE mod_log_channel_id = VALUES(mod_log_channel_id)`, [guild.id, log.id]);
        before.moderation_config = { mod_log_channel_id: mod?.mod_log_channel_id ?? null };
        after.moderation_config = { mod_log_channel_id: log.id };
    }

    const on = [];
    for (const b of ready) {
        const row = rows.get(b.key);
        const set = { ...startAt(b, row), ...b.mild };
        // Anti-nuke posts in its own alert channel and the server log only, never in the mod log, so it is given one here.
        if (b.key === 'antiNuke' && !guild.channels.cache.has(String(row?.alert_channel_id))) set.alert_channel_id = log.id;
        try {
            if (b.key === 'antiNuke') await enableAntiNuke(guild, { by, where, set });
            else await enable(b.table, 'enabled', set)(guild);
            on.push(b);
            // What Undo looks at and puts back: the switch, the response and the alert channel, not the limits somebody may tune later.
            const chosen = Object.fromEntries(Object.entries({ enabled: 1, ...set }).filter(([c]) => !(c in (b.fresh || {}))));
            before[b.table] = row ? Object.fromEntries(Object.keys(chosen).map((c) => [c, row[c] ?? null])) : null;
            after[b.table] = chosen;
        } catch (err) {
            logger.error(`[Basics] ${b.key} in ${guild.id}: ${err.message}`);
            stayed.push({ key: b.key, label: b.label, why: 'It could not be saved. Try again in a moment.' });
        }
    }
    configCache.invalidateGuild(String(guild.id));

    const lines = [...on.map((b) => `**${b.label}** is on.`), ...stayed.map((s) => `**${s.label}** stays off. ${s.why}`)];
    if (!on.length) return { ok: true, on: [], stayed: stayed.map(({ label, why }) => ({ label, why })), log: { id: log.id, name: log.name, made }, changeId: null };
    await tell(guild, log, { title: 'The basics are on', lines, by, where });
    const changeId = await recordChange({
        guildId: guild.id, user: by, page: 'overview', method: 'POST', route: 'basics', revertable: true, detail: { basics: { before, after } },
        summary: `Turned on the basics: ${namesOf(on)}. Alerts go to #${log.name}.`,
    });
    logger.info(`[Basics] ${guild.id}: on ${on.map((b) => b.key).join(',') || '-'}; stayed off ${stayed.map((s) => s.key).join(',') || '-'}; ${where}`);
    return { ok: true, on: on.map((b) => b.label), stayed: stayed.map(({ label, why }) => ({ label, why })), log: { id: log.id, name: log.name, made }, changeId };
}

const same = (a, b) => String(a ?? '') === String(b ?? '');

/**
 * Put one turnOnBasics() back: off again, with the settings from before. Refused when one of them was changed since, like every
 * other Revert. A channel that was made stays; the mod log goes back to what it was unless somebody picked another since.
 * @param {{ before: object, after: object }} change   the recorded detail
 */
export async function undoBasics(guild, { before = {}, after = {} }, { by = null, where = 'Dashboard', changeId = null } = {}) {
    const rows = await rowsOf(guild.id);
    const mine = BASICS.filter((b) => after[b.table]);
    const moved = mine.filter((b) => Object.entries(after[b.table]).some(([col, v]) => !same(rows.get(b.key)?.[col], v)));
    if (moved.length) return { ok: false, error: `Changed again since: ${namesOf(moved)}. Switch off what you do not want on its own page.` };

    const log = await alertChannel(guild);
    for (const b of mine) {
        const was = before[b.table] || { enabled: 0 };   // never set up before: off, and the rest stays for next time
        const cols = ['enabled', ...Object.keys(b.mild), 'alert_channel_id'].filter((c) => c in was && c in after[b.table]);
        await pool.execute(`UPDATE ${b.table} SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE guild_id = ?`, [...cols.map((c) => was[c]), guild.id]);
        if (b.key === 'antiNuke') {
            global.botManager?.getClientForGuild?.(guild.id)?.antiNukeManager?.invalidateConfigCache?.(guild.id);
            await logAntiNukeChange(guild, rows.get(b.key), { by, where });
        }
    }
    if (after.moderation_config) {
        await pool.execute('UPDATE moderation_config SET mod_log_channel_id = ? WHERE guild_id = ? AND mod_log_channel_id = ?',
            [before.moderation_config?.mod_log_channel_id ?? null, guild.id, after.moderation_config.mod_log_channel_id]);
    }
    configCache.invalidateGuild(String(guild.id));
    await tell(guild, log, { title: 'The basics are off again', lines: mine.map((b) => `**${b.label}** is off.`), by, where });
    await recordChange({
        guildId: guild.id, user: by, page: 'overview', method: 'REVERT', route: 'basics', revertOf: changeId,
        summary: `Reverted. Off again: ${namesOf(mine)}.`,
    });
    return { ok: true, message: `Off again: ${namesOf(mine)}${after.moderation_config && log ? `. #${log.name} was kept` : ''}` };
}

export default { BASICS, basicsPlan, turnOnBasics, undoBasics };
