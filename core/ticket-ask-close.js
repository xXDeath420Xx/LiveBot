/**
 * "Ask to close" (migration 663): staff ask the member whether their ticket can be closed. Yes closes it like any other ticket. No,
 * or writing in the ticket, keeps it open. A panel can give the member a number of hours (ticket_panels.ask_close_hours): without an
 * answer the ticket closes then. Empty: it waits.
 *
 * The button on a ticket's first message (panel switch ask_close_button), /support ticket ask-close and the ticket's details on the
 * dashboard all call askToClose(). A new question takes the place of the old one; deleting the question takes it back.
 *   tickets.close_asked_at, close_ask_message_id   the open question
 *   tickets.close_due_at                           when it closes without an answer (jobs/ticket-quiet-scheduler.js, every 5 minutes)
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { isChannelGone } from '../utils/guild-channel.js';
import { themeColor } from './guild-theme.js';
import { ticketButtonId } from './ticket-rules.js';
import { closeTicket, loadTicketPanel, markTicketChannelGone } from './ticket-manager.js';
import { withRealReplies } from './ticket-quiet.js';

const HOUR = 60 * 60 * 1000;
const UNKNOWN_MESSAGE = 10008, UNKNOWN_MEMBER = 10007;
export const MAX_ASK_HOURS = 720;

const whole = (ms) => Math.floor(ms / 1000) * 1000;   // the columns keep seconds
const at = (value) => (value ? new Date(value).getTime() || 0 : 0);

/** Forget the open question. `answered`: the member spoke, so it is staff's turn again. */
const forget = (db, ticketId, { answered = false } = {}) => db.execute(
    `UPDATE tickets SET close_asked_at = NULL, close_ask_message_id = NULL, close_due_at = NULL${answered ? ', last_user_reply_at = NOW()' : ''} WHERE id = ?`, [ticketId]);

/** Take the buttons off a question that no longer counts. */
const retire = (channel, messageId) => (messageId ? channel.messages.edit(messageId, { components: [] }).catch(() => {}) : null);

/**
 * Ask the member of an open ticket.
 * @param {{ guild, channel, ticket: object, panel: object|null, actor: import('discord.js').User }} what  actor: the staff member who asks
 * @returns {Promise<{ ok: boolean, error?: string, closesAt?: Date|null }>}
 */
export async function askToClose({ guild, channel, ticket, panel, actor, db = pool, now = Date.now() }) {
    if (ticket.status !== 'open') return { ok: false, error: 'This ticket has already been closed.' };
    if (!Number(ticket.user_id)) return { ok: false, error: 'This ticket came in through the website, so there is nobody here to ask. Close it when it is done.' };
    const left = await guild.members.fetch(String(ticket.user_id)).then(() => false, (err) => Number(err?.code) === UNKNOWN_MEMBER);
    if (left) return { ok: false, error: 'The member has left the server, so nobody can answer. Close the ticket instead.' };

    const hours = Number(panel?.ask_close_hours) || 0;
    const closesAt = hours ? new Date(whole(now + hours * HOUR)) : null;
    const [claim] = await db.execute(
        `UPDATE tickets SET close_asked_at = ?, close_ask_message_id = NULL, close_due_at = NULL
          WHERE id = ? AND status = 'open' AND (close_asked_at IS NULL OR close_asked_at < ?)`,
        [new Date(whole(now)), ticket.id, new Date(now - 10_000)]);
    if (!claim.affectedRows) return { ok: false, error: 'The member was asked just now.' };
    await retire(channel, ticket.close_ask_message_id);
    let question;
    try {
        question = await channel.send({
            content: `<@${ticket.user_id}>`,
            embeds: [new EmbedBuilder().setColor(themeColor(guild.id, 'primary'))
                .setDescription(`${actor} asks if this ticket can be closed. If you still need help, press No or write here.${closesAt ? `\nWithout an answer it closes <t:${closesAt.getTime() / 1000}:R>.` : ''}`)],
            components: [new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(ticketButtonId('acy', ticket.id)).setLabel('Yes, close it').setStyle(ButtonStyle.Success),
                new ButtonBuilder().setCustomId(ticketButtonId('acn', ticket.id)).setLabel('No, keep it open').setStyle(ButtonStyle.Secondary),
            )],
            allowedMentions: { parse: [], users: [String(ticket.user_id)] },
        });
    } catch (err) {
        await forget(db, ticket.id);
        return { ok: false, error: `The question could not be posted in the ticket: ${err.message}` };
    }
    // Only now, with a question the member can see, can the time run.
    await db.execute('UPDATE tickets SET close_ask_message_id = ?, close_due_at = ? WHERE id = ?', [question.id, closesAt, ticket.id]);
    logger.info(`Ticket #${ticket.id}: ${actor.id} asked the member to close it`, { guildId: guild.id, category: 'tickets' });
    return { ok: true, closesAt };
}

/** What staff read after asking. */
export const askedText = ({ closesAt }) => `Asked. ${closesAt ? `Without an answer the ticket closes <t:${closesAt.getTime() / 1000}:R>.` : 'The ticket stays open until the member answers.'} Delete the question to take it back.`;

/** The member said no: the question is over and staff's turn has come. */
export async function keepTicketOpen(ticketId, db = pool) {
    await forget(db, ticketId, { answered: true });
}

/** Close the tickets whose member did not answer in time. */
export async function runAskedCloses({ db = pool, botManager = globalThis.botManager, now = Date.now(), close = closeTicket } = {}) {
    let due;
    try {
        [due] = await db.execute("SELECT * FROM tickets WHERE status = 'open' AND close_due_at <= ?", [new Date(now)]);
    } catch (err) {
        if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;   // before migration 663 nobody was asked
        return 0;
    }
    let closed = 0;
    for (const row of due) {
        try {
            if (await closeUnanswered(row, { db, botManager, now, close })) closed++;
        } catch (err) {
            logger.info(`[ticket] unanswered ticket #${row.id} skipped until the next pass: ${err.message}`, { guildId: row.guild_id });
        }
    }
    return closed;
}

async function closeUnanswered(row, { db, botManager, now, close }) {
    const client = botManager?.getClientForGuild?.(row.guild_id);
    const guild = client?.guilds?.cache?.get(String(row.guild_id));
    if (!guild) return false;
    let channel;
    try {
        channel = await guild.channels.fetch(row.channel_id);
    } catch (err) {
        if (!isChannelGone(err)) throw err;
        await markTicketChannelGone(row.channel_id, db, row.guild_id);
        return false;
    }
    const ticket = await withRealReplies(row, channel);
    const withdrawn = await channel.messages.fetch(row.close_ask_message_id).then(() => false, (err) => { if (Number(err?.code) !== UNKNOWN_MESSAGE) throw err; return true; });
    if (withdrawn || at(ticket.last_user_reply_at) > at(row.close_asked_at)) {   // taken back, or answered in words
        await forget(db, row.id);
        if (!withdrawn) await retire(channel, row.close_ask_message_id);
        return false;
    }
    const [claim] = await db.execute("UPDATE tickets SET close_due_at = NULL WHERE id = ? AND status = 'open' AND close_due_at = ?", [row.id, row.close_due_at]);
    if (!claim.affectedRows) return false;
    await retire(channel, row.close_ask_message_id);
    await channel.send({
        embeds: [new EmbedBuilder().setColor(themeColor(guild.id, 'danger')).setDescription('Nobody answered whether this ticket can be closed, so it is being closed.')],
        allowedMentions: { parse: [] },
    }).catch(() => {});
    const result = await close(client, guild, channel, ticket, client.user, await loadTicketPanel(ticket, db), 'The member did not answer when asked to close it', { db });
    if (result.success) return true;
    await db.execute('UPDATE tickets SET close_due_at = ? WHERE id = ?', [new Date(whole(now + HOUR)), row.id]);   // once more in an hour
    logger.warn(`[ticket] closing unanswered ticket #${row.id}: ${result.warning || result.error?.message}`, { guildId: guild.id });
    return false;
}
