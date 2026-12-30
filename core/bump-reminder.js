/**
 * Bump reminders (Reminders page; table bump_reminders, migration 662): the bot says once that the server can be bumped on DISBOARD
 * again, in the channel and to the role the server chose.
 *
 * It starts with DISBOARD's own "Bump done" post and nothing else: events/messageCreate.js, and messageUpdate.js for an answer that
 * arrives as an edit, hand over that bot's messages, and the one that says a bump worked sets remind_at. That is the one reminder the
 * server is owed; the next bump moves it. jobs/bump-reminder-scheduler.js (bot process, every minute) sends what is due and clears
 * remind_at first, so it is never sent twice. In quiet hours it waits and goes out when they are over.
 * Who bumped is not kept.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { shouldIgnoreGuild } from '../utils/custom-bot-check.js';
import { clockInZone, getGuildTimezone } from '../utils/guild-timezone.js';
import { pingProblem } from './feed-target.js';
import { refusePostChange } from './staff-rights.js';

export const DISBOARD_ID = '302050872383242240';
/** DISBOARD's own wait between two bumps, in minutes. A server with one of its paid plans may have a shorter one. */
export const WAIT = Object.freeze({ default: 120, min: 10, max: 1440 });
export const MESSAGE_MAX = 1500;
export const DEFAULT_MESSAGE = 'The server can be bumped on DISBOARD again. Type `/bump` to do it.';
const LATE_MS = 36 * 60 * 60 * 1000;   // the bot was away for this long: too late to be of use
const notMigrated = (err) => err?.code === 'ER_NO_SUCH_TABLE' || err?.code === 'ER_BAD_FIELD_ERROR';

/** DISBOARD's answer to a bump that worked. The picture is the same in every language it speaks; the words are not. */
export function isBumpDone(message) {
    return message.author?.id === DISBOARD_ID && (message.embeds ?? []).some((embed) =>
        /^https:\/\/disboard\.org\/images\/bot-command-image-bump/.test(embed.image?.url ?? '') || /\bbump done\b/i.test(embed.description ?? ''));
}

/** A message by DISBOARD. Never throws. */
export async function onDisboardMessage(message, { db = pool, now = Date.now() } = {}) {
    try {
        if (!message.guild || !isBumpDone(message)) return;
        if (message.client.isDefaultBot && await shouldIgnoreGuild(message.guild.id)) return;   // the server's own bot sees it too
        const [[s]] = await db.execute('SELECT enabled, wait_minutes FROM bump_reminders WHERE guild_id = ?', [message.guild.id]);
        if (!Number(s?.enabled)) return;
        const bumped = Math.floor(message.createdTimestamp / 1000) * 1000;
        const due = bumped + s.wait_minutes * 60_000;
        if (due <= now) return;   // an old post that Discord sent again
        await db.execute(
            `UPDATE bump_reminders SET last_bump_at = ?, last_bump_channel_id = ?, remind_at = ?, problem = NULL
              WHERE guild_id = ? AND (last_bump_at IS NULL OR last_bump_at < ?)`,
            [new Date(bumped), message.channelId ?? message.channel.id, new Date(due), message.guild.id, new Date(bumped)]);
    } catch (err) {
        if (!notMigrated(err)) logger.warn(`[BumpReminder] ${err.message}`, { guildId: message.guild?.id, category: 'reminders' });
    }
}

/** Is it quiet now? `from` and `to` are times of day such as 23:00 and 08:00; `minutes` is the time in the server, since midnight. */
export function isQuiet(from, to, minutes) {
    const [a, b] = [from, to].map((t) => { const m = /^(\d\d):(\d\d)$/.exec(t ?? ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; });
    if (a === null || b === null || a === b) return false;
    return a < b ? minutes >= a && minutes < b : minutes >= a || minutes < b;
}

/** What the reminder says. Only the chosen role is pinged, whatever is written in the text. */
export function reminderPayload(s, role) {
    return { content: `${role ? `<@&${role.id}> ` : ''}${s.message || DEFAULT_MESSAGE}`, allowedMentions: { parse: [], roles: role ? [role.id] : [] } };
}

/** Post it. Returns what went wrong, for the page, or null. */
async function send(guild, s) {
    const id = s.channel_id || s.last_bump_channel_id;
    const channel = guild.channels.cache.get(id) ?? await guild.channels.fetch(id).catch(() => null);   // a thread may not be cached
    if (!channel?.isTextBased?.()) return 'The last reminder was not posted: its channel no longer exists.';
    try {
        await channel.send(reminderPayload(s, s.role_id ? guild.roles.cache.get(s.role_id) : null));
        return null;
    } catch (err) {
        logger.info(`[BumpReminder] not posted in ${id}: ${err.message}`, { guildId: guild.id, category: 'reminders' });
        return err?.code === 50013 || err?.code === 50001
            ? `The last reminder was not posted: the bot may not write in #${channel.name}.`
            : 'The last reminder was not posted: Discord did not accept it.';
    }
}

/** Send what is due. */
export async function runBumpReminders({ db = pool, botManager = globalThis.botManager, now = Date.now() } = {}) {
    let due;
    try {
        [due] = await db.execute('SELECT * FROM bump_reminders WHERE enabled = 1 AND remind_at <= ?', [new Date(now)]);
    } catch (err) {
        if (!notMigrated(err)) throw err;
        return;
    }
    for (const s of due) {
        try {
            const guild = botManager?.getClientForGuild?.(s.guild_id)?.guilds?.cache?.get(s.guild_id);
            if (!guild) continue;   // its bot is not connected: the next minute tries again
            if (s.quiet_from && isQuiet(s.quiet_from, s.quiet_to, clockInZone(now, await getGuildTimezone(s.guild_id)).minutes)) continue;
            const late = now - new Date(s.remind_at).getTime() > LATE_MS;
            const [claim] = await db.execute(
                'UPDATE bump_reminders SET remind_at = NULL, reminded_at = ? WHERE guild_id = ? AND remind_at = ?',
                [late ? s.reminded_at : new Date(now), s.guild_id, s.remind_at]);
            if (!claim.affectedRows || late) continue;
            const problem = await send(guild, s);
            if (problem !== (s.problem ?? null)) await db.execute('UPDATE bump_reminders SET problem = ? WHERE guild_id = ?', [problem, s.guild_id]);
        } catch (err) {
            logger.warn(`[BumpReminder] ${err.message}`, { guildId: s.guild_id, category: 'reminders' });
        }
    }
}

// ── the page ────────────────────────────────────────────────────────────────────────────────

/** What the Reminders page shows: the saved row (or what a new one would be), the server's time zone, and why a ping would not work. */
export async function loadBumpReminder(guildId, guild, { db = pool } = {}) {
    let row = null;
    try {
        [[row]] = await db.execute('SELECT * FROM bump_reminders WHERE guild_id = ?', [guildId]);
    } catch (err) {
        if (!notMigrated(err)) throw err;
    }
    const s = row ?? { enabled: 0, wait_minutes: WAIT.default };
    const channel = s.channel_id ? guild?.channels?.cache?.get(s.channel_id) ?? null : null;
    return { ...s, timezone: await getGuildTimezone(guildId), pingNote: s.role_id && guild ? pingProblem(guild, channel, s.role_id) : null };
}

const timeOf = (raw) => /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(raw ?? '').trim())?.[0] ?? null;

/** Save the form of the Reminders page. Returns the sentence that refuses it, or null when it is saved. */
export async function saveBumpReminder({ guild, userId, body, db = pool }) {
    const [[was]] = await db.execute('SELECT * FROM bump_reminders WHERE guild_id = ?', [guild.id]);
    const channelId = String(body.bump_channel_id || '') || null;
    const roleId = String(body.bump_role_id || '') || null;
    const enabled = body.bump_enabled ? 1 : 0;
    const message = String(body.bump_message ?? '').replace(/\r\n/g, '\n').trim();
    if (message.length > MESSAGE_MAX) return `The text of the bump reminder can have at most ${MESSAGE_MAX} characters.`;
    const wait = Math.round(Number(body.bump_wait || WAIT.default));
    if (!(wait >= WAIT.min && wait <= WAIT.max)) return `The wait after a bump has to be between ${WAIT.min} and ${WAIT.max} minutes.`;
    const refused = await refusePostChange(guild, userId, {
        was: was && { on: Number(was.enabled), role: was.role_id, channel: was.channel_id, message: was.message, wait: Number(was.wait_minutes) },
        now: { on: enabled, role: roleId, channel: channelId, message, wait },
    });
    if (refused) return refused;
    const [from, to] = [body.bump_quiet_from, body.bump_quiet_to].map(timeOf);
    if (!from !== !to) return 'Quiet hours need a start and an end. Leave both empty for none.';
    if (from && from === to) return 'Quiet hours cannot start and end at the same time. Leave both empty for none.';
    // A reminder that is still to come follows the new wait. Switching off drops it.
    const remindAt = enabled && was?.remind_at && was.last_bump_at ? new Date(new Date(was.last_bump_at).getTime() + wait * 60_000) : null;
    await db.execute(
        `INSERT INTO bump_reminders (guild_id, enabled, channel_id, role_id, message, wait_minutes, quiet_from, quiet_to, remind_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), channel_id = VALUES(channel_id), role_id = VALUES(role_id), message = VALUES(message),
             wait_minutes = VALUES(wait_minutes), quiet_from = VALUES(quiet_from), quiet_to = VALUES(quiet_to), remind_at = VALUES(remind_at), problem = NULL`,
        [guild.id, enabled, channelId, roleId, message || null, wait, from, to, remindAt]);
    return null;
}
