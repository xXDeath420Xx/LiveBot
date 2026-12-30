/**
 * Quiet tickets (migration 617): two settings per ticket panel, off unless a number of days is set.
 *
 *   ticket_panels.remind_staff_days  a member has waited this long for an answer: the panel's staff roles, or whoever
 *                                    claimed the ticket, are mentioned in it, once per wait
 *   ticket_panels.close_quiet_days   nobody has written in it for this long: it is closed like any other ticket. The
 *                                    member is told in the ticket at least a day before, and a message from anybody
 *                                    keeps it open
 *
 * jobs/ticket-quiet-scheduler.js runs this every hour in the bot process. last_user_reply_at and last_staff_reply_at
 * (core/ticket-activity.js) find the tickets; the channel itself is read before anything is posted, because those miss
 * what was written while the bot was away.
 */
import { EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { isChannelGone } from '../utils/guild-channel.js';
import { themeColor } from './guild-theme.js';
import { replyColumn } from './ticket-activity.js';
import { closeTicket, liveStaffRoleIds, loadTicketPanel, markTicketChannelGone } from './ticket-manager.js';

const DAY = 24 * 60 * 60 * 1000;
export const MIN_CLOSE_DAYS = 2;   // so that the notice a day before always fits

const at = (value) => (value ? new Date(value).getTime() || 0 : 0);
const days = (ms) => { const n = Math.floor(ms / DAY); return `${n} day${n === 1 ? '' : 's'}`; };

/**
 * Where a ticket stands: when somebody last wrote in it, since when the member waits for staff (null: they do not),
 * and what it is due for: 'remind' and 'warn' (it closes in a day), or only 'close'.
 * @param {object} t  a tickets row with its panel's remind_staff_days and close_quiet_days
 */
export function quietState(t, now = Date.now()) {
    const opened = Math.max(at(t.created_at), at(t.reopened_at));
    const staff = at(t.last_staff_reply_at);
    const member = Math.max(opened, at(t.last_user_reply_at));   // opening the ticket is the member's first word
    const quietSince = Math.max(member, staff);
    // Never answered: since it was opened, however often the member wrote again. Else since their last message.
    const waitingSince = member <= staff ? null : staff > opened ? member : opened;
    const steps = [];

    const remindDays = Number(t.remind_staff_days) || 0;
    if (remindDays >= 1 && waitingSince !== null && now - waitingSince >= remindDays * DAY && at(t.staff_reminded_at) <= waitingSince) steps.push('remind');

    const closeDays = Number(t.close_quiet_days) || 0;
    if (closeDays >= MIN_CLOSE_DAYS) {
        const warned = at(t.close_warned_at);
        if (warned <= quietSince) {
            if (now - quietSince >= (closeDays - 1) * DAY) steps.push('warn');
        } else if (now - quietSince >= closeDays * DAY && now - warned >= DAY) {
            return { quietSince, waitingSince, steps: ['close'] };
        }
    }
    return { quietSince, waitingSince, steps };
}

/** The ticket with its reply times brought up to date from the channel's latest messages by people. */
export async function withRealReplies(ticket, channel) {
    const fresh = { ...ticket };
    for (const m of (await channel.messages.fetch({ limit: 50 })).values()) {
        const column = replyColumn(ticket.user_id, m.author?.id, !!m.author?.bot);
        if (column && m.createdTimestamp > at(fresh[column])) fresh[column] = m.createdTimestamp;
    }
    return fresh;
}

const mark = (db, ticketId, column) => db.execute(`UPDATE tickets SET ${column} = NOW() WHERE id = ? AND status = 'open'`, [ticketId]);

/**
 * One pass over the open tickets of panels that use either setting.
 * @returns {Promise<{ reminded: number, warned: number, closed: number }>}
 */
export async function runQuietTickets({ db = pool, botManager = globalThis.botManager, now = Date.now(), close = closeTicket } = {}) {
    const done = { reminded: 0, warned: 0, closed: 0 };
    let tickets;
    try {
        [tickets] = await db.execute(
            `SELECT t.*, p.remind_staff_days, p.close_quiet_days
               FROM tickets t
               JOIN ticket_panels p ON p.panel_id = t.panel_id AND p.guild_id = t.guild_id
              WHERE t.status = 'open' AND (p.remind_staff_days > 0 OR p.close_quiet_days > 0)`);
    } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') logger.warn(`[ticket] quiet tickets not checked: ${err.message}`);
        return done;   // before migration 617 there is nothing to do
    }
    for (const ticket of tickets) {
        if (!quietState(ticket, now).steps.length) continue;
        try {
            await handle(ticket, { db, botManager, now, close, done });
        } catch (err) {
            logger.info(`[ticket] quiet ticket #${ticket.id} skipped until the next pass: ${err.message}`, { guildId: ticket.guild_id });
        }
    }
    if (done.reminded || done.warned || done.closed) logger.info(`[ticket] quiet tickets: ${done.reminded} reminders, ${done.warned} notices, ${done.closed} closed`);
    return done;
}

async function handle(row, { db, botManager, now, close, done }) {
    const client = botManager?.getClientForGuild?.(row.guild_id);
    const guild = client?.guilds?.cache?.get(String(row.guild_id));
    if (!guild) return;
    let channel;
    try {
        channel = await guild.channels.fetch(row.channel_id);
    } catch (err) {
        if (!isChannelGone(err)) throw err;
        await markTicketChannelGone(row.channel_id, db, row.guild_id);
        return;
    }
    const ticket = await withRealReplies(row, channel);
    const { quietSince, waitingSince, steps } = quietState(ticket, now);
    if (!steps.length) return;
    const panel = await loadTicketPanel(ticket, db);
    const quiet = now - quietSince;
    const say = (colour, text, { users = [], roles = [] } = {}) => channel.send({
        content: [...users.map(id => `<@${id}>`), ...roles.map(id => `<@&${id}>`)].join(' ') || undefined,
        embeds: [new EmbedBuilder().setColor(themeColor(guild.id, colour)).setDescription(text)],
        allowedMentions: { parse: [], users, roles },
    });

    // Marked after the post went out: a notice that could not be posted is tried again, and never leads to a close.
    for (const step of steps) {
        if (step === 'remind') {
            const roles = ticket.claimed_by_id ? [] : liveStaffRoleIds(panel, guild);
            const users = [ticket.claimed_by_id || (roles.length ? null : panel?.extra_viewer_id)].filter(Boolean).map(String);
            await say('warning', `This ticket has been waiting for an answer from staff for ${days(now - waitingSince)}.`, { users, roles });
            await mark(db, ticket.id, 'staff_reminded_at');
            done.reminded++;
        } else if (step === 'warn') {
            const closes = Math.max(now + DAY, quietSince + Number(ticket.close_quiet_days) * DAY);
            // A website applicant (user_id '0') has no Discord account to mention.
            await say('warning', `Nobody has written here for ${days(quiet)}. This ticket closes <t:${Math.floor(closes / 1000)}:R> unless somebody writes a message in it.`,
                { users: Number(ticket.user_id) ? [String(ticket.user_id)] : [] });
            await mark(db, ticket.id, 'close_warned_at');
            done.warned++;
        } else {
            await say('danger', `Nobody has written here for ${days(quiet)}, so this ticket is being closed.`);
            const result = await close(client, guild, channel, ticket, client.user, panel, `Nobody wrote in it for ${days(quiet)}`, { db });
            if (result.success) done.closed++;
            else await mark(db, ticket.id, 'close_warned_at');   // the next try is a day from now, not every hour
            if (!result.success || result.warning) logger.warn(`[ticket] closing quiet ticket #${ticket.id}: ${result.warning || result.error?.message}`, { guildId: guild.id });
        }
    }
}
