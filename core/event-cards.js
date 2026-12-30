/**
 * Event sign-ups: the game night card (/steam night) for anything a server plans (migration 665).
 *
 * A card is a row of steam_game_nights and the answers to it are steam_game_night_rsvps, with the same three buttons. A row without a
 * title is a game night and is drawn by core/steam-library-manager.js, as always; a row with a title is an event and is drawn here:
 *   seats     go to the first who say "I'm in", by the time of their answer. The others wait in line, and whoever moves up is told
 *   reminder  one message under the card, for the people who are in
 *   repeats   an hour after the start the card closes and the card for the next time is posted, with nobody on it yet
 * An event can come from a poll that finds its date (core/event-date-polls.js), and go into people's calendars (core/event-calendar.js).
 * Everything is said in the channel under the card, nothing by DM. The dashboard (page event-reminders, API
 * dashboard/routes/api/features/event-cards.js), /schedule signup and the buttons (interactions/buttons/steam_library.js) all go through
 * this file; what is due is done every minute by jobs/event-card-scheduler.js in the bot process, and each step is claimed in the database
 * first.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, embedLength, escapeMarkdown } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { guildChannel, isChannelGone } from '../utils/guild-channel.js';
import { getLocalDateParts } from '../utils/guild-timezone.js';
import { nameEmbedMentions } from './embed-user-names.js';
import { themeColor } from './guild-theme.js';
import { buildRule, describeRule, isValidTimeZone, localToUtc, nextOccurrenceAfter, parseLocalDateTime, parseRule } from './recurrence-rule.js';
import { discardReplacedUpload } from './server-image-uploads.js';
import { refusePostChange } from './staff-rights.js';
import { parseWhen } from './steam-library-manager.js';

/** The note and the lists of people share Discord's 6000 characters for one message. */
export const TITLE_MAX = 200, NOTE_MAX = 1500, SEATS_MAX = 9999;
export const REMIND = Object.freeze({ min: 5, max: 10080 });   // minutes: up to a week
export const REPEATS = Object.freeze({ 'daily:1': 'Every day', 'weekly:1': 'Every week', 'weekly:2': 'Every 2 weeks', 'monthly:1': 'Every month' });
const CLOSES_AFTER = 60 * 60 * 1000;    // after the start
const TRY_AGAIN = 15 * 60 * 1000;       // a card that could not be posted
const UNKNOWN_MESSAGE = 10008, NO_ACCESS = [50001, 50013];
const OVER = 'That event is over, or somebody deleted it.';
export const DELETED = 'Its card was deleted in Discord. Post it again if people should still see it.';

export const notMigrated = (err) => err?.code === 'ER_NO_SUCH_TABLE' || err?.code === 'ER_BAD_FIELD_ERROR';
const ms = (value) => (value ? new Date(value).getTime() : 0);
const stamp = (row, style) => `<t:${Math.floor(ms(row.starts_at) / 1000)}:${style}>`;
const named = (row) => `**${escapeMarkdown(row.title)}**`;
export const repeatOf = (rule) => { const r = parseRule(rule); return r ? `${r.freq}:${r.interval}` : ''; };
export const repeatText = (rule) => { const r = parseRule(rule); return r ? describeRule(r) : ''; };

/** 90 -> "1 hour 30 minutes" */
export function span(minutes) {
    const parts = [['day', 1440], ['hour', 60], ['minute', 1]].map(([unit, size]) => { const n = Math.floor(minutes / size); minutes -= n * size; return n && `${n} ${unit}${n === 1 ? '' : 's'}`; });
    return parts.filter(Boolean).join(' ');
}

// ── what somebody typed ─────────────────────────────────────────────────────────────────────

export function startOf(text, zone) {
    const p = parseLocalDateTime(text);
    const at = p ? localToUtc(p.year, p.month, p.day, p.hour, p.minute, zone) : parseWhen(text)?.getTime();
    return Number.isFinite(at) ? new Date(Math.floor(at / 60_000) * 60_000) : null;
}

/** The time on the wall in `zone`, as recurrence rules want it. */
function wallClock(date, zone) {
    const p = getLocalDateParts(date, zone);
    const two = (n) => String(n).padStart(2, '0');
    return `${p.year}-${two(p.month + 1)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)}`;
}

const line = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** The title, the details, the channel and the role, which an event and a date poll have in common. `what`: "An event". */
export function cleanWords(input, what) {
    const title = line(input.title), channel = line(input.channel_id);
    const note = String(input.note ?? '').replace(/\r\n/g, '\n').trim();
    if (!title) return { error: `${what} needs a title.` };
    if (title.length > TITLE_MAX) return { error: `The title can have at most ${TITLE_MAX} characters.` };
    if (note.length > NOTE_MAX) return { error: `The details can have at most ${NOTE_MAX} characters.` };
    if (!channel) return { error: 'Choose a channel for the card.' };
    return { words: { title, note: note || null, channel_id: channel, ping_role_id: line(input.ping_role_id) || null } };
}

/**
 * Check an event before it is saved.
 * @param {{ title, start, timezone?, channel_id, note?, image_url?, seats?, remind_minutes?, repeat?, ping_role_id? }} input
 *        start: "2027-01-15 20:00" in `timezone` (an IANA name, else UTC), "in 2h 30m" or <t:…>; repeat: a key of REPEATS
 * @param {{ was?: object, now?: number }} [options]  was: the saved row, when it is changed
 * @returns {{ event: object } | { error: string }}   event: the columns to save
 */
export function cleanEvent(input, { was = null, now = Date.now() } = {}) {
    const number = (v, min, max) => { const text = line(v); if (!text) return null; const n = Number(text); return Number.isInteger(n) && n >= min && n <= max ? n : NaN; };
    const image = line(input.image_url), repeat = line(input.repeat);
    const { words, error } = cleanWords(input, 'An event');
    if (error) return { error };
    if (image && (image.length > 500 || !/^https:\/\/[^\s/]+\.\S+$/.test(image))) return { error: 'The link to the picture has to start with https:// and can have at most 500 characters.' };
    const seats = number(input.seats, 1, SEATS_MAX);
    if (Number.isNaN(seats)) return { error: `The number of seats has to be between 1 and ${SEATS_MAX}. Leave it empty for no limit.` };
    const remind = number(input.remind_minutes, REMIND.min, REMIND.max);
    if (Number.isNaN(remind)) return { error: `The reminder can go out between ${REMIND.min} and ${REMIND.max} minutes before the start. Leave it empty for none.` };
    if (repeat && !Object.hasOwn(REPEATS, repeat)) return { error: 'Choose from the list how often it repeats.' };

    const zone = isValidTimeZone(input.timezone) ? input.timezone : 'UTC';
    const startsAt = startOf(input.start, zone);
    if (!startsAt) return { error: 'Write the start as 2027-01-15 20:00 (year-month-day hour:minute), or as "in 2h 30m".' };
    const moved = startsAt.getTime() !== ms(was?.starts_at);
    if (moved && startsAt.getTime() <= now) return { error: 'That start is in the past.' };
    // The rule keeps the time zone it was made in, unless the start or the rhythm changes.
    const [freq, interval] = repeat.split(':');
    const rule = !repeat ? null : !moved && repeatOf(was.repeat_rule) === repeat ? was.repeat_rule
        : JSON.stringify(buildRule({ freq, interval: Number(interval), tz: zone, start: wallClock(startsAt, zone) }));
    return { event: {
        ...words, image_url: image || null, seats, starts_at: startsAt, remind_minutes: remind, repeat_rule: rule,
    } };
}

/** What decides what is posted and when, for the rights of whoever saves it (core/staff-rights.js). */
const asPost = (e) => ({ on: true, role: e.ping_role_id, channel: e.channel_id, title: e.title, note: e.note, image: e.image_url, start: ms(e.starts_at), repeat: repeatOf(e.repeat_rule) });

// ── the card ────────────────────────────────────────────────────────────────────────────────

const answersTo = async (id, db) => (await db.execute(
    'SELECT discord_user_id AS id, status, waited FROM steam_game_night_rsvps WHERE night_id = ? ORDER BY updated_at, discord_user_id', [id]))[0];

/** Who has a seat, who waits for one and who else answered, each in the order they answered. */
export function seating(answers, seats) {
    const those = (status) => answers.filter((a) => a.status === status);
    const yes = those('in');
    return { seated: seats ? yes.slice(0, seats) : yes, waiting: seats ? yes.slice(seats) : [], maybe: those('maybe'), out: those('out') };
}

/** As many people as fit in a field, and how many more there are. */
function people(answers, numbered = false) {
    let text = '';
    for (const [i, { id }] of answers.entries()) {
        const next = `${text && ', '}${numbered ? `${i + 1}. ` : ''}<@${id}>`;
        if (text.length + next.length > 900) return `${text} and ${answers.length - i} more`;
        text += next;
    }
    return text || 'Nobody yet';
}

/** The message for an event. Names instead of mentions where the bot knows them: a phone cannot draw everybody. */
export async function eventMessage(row, guild, { db = pool, answers = null } = {}) {
    const { seated, waiting, maybe, out } = seating(answers ?? await answersTo(row.id, db), row.seats);
    const open = !row.closed_at;
    const embed = new EmbedBuilder()
        .setColor(themeColor(row.guild_id, row.cancelled ? 'danger' : 'primary'))
        .setTitle(`${Number(row.cancelled) ? 'Cancelled: ' : ''}${row.title}`)
        .addFields({ name: 'When', value: `${stamp(row, 'F')} (${stamp(row, 'R')})` }, { name: 'Host', value: `<@${row.host_id}>`, inline: true });
    if (row.note) embed.setDescription(row.note);
    if (row.image_url) embed.setImage(row.image_url);
    if (row.repeat_rule && open) embed.addFields({ name: 'Repeats', value: repeatText(row.repeat_rule), inline: true });
    embed.addFields({ name: `In (${seated.length}${row.seats ? ` of ${row.seats}` : ''})`, value: people(seated) });
    if (waiting.length) embed.addFields({ name: `Waiting list (${waiting.length})`, value: people(waiting, true) });
    if (maybe.length) embed.addFields({ name: `Maybe (${maybe.length})`, value: people(maybe) });
    if (out.length) embed.addFields({ name: `Cannot come (${out.length})`, value: people(out) });
    if (!open) embed.setFooter({ text: 'Sign-up is closed.' });
    else if (row.remind_minutes) embed.setFooter({ text: `Everybody who is in is reminded here ${span(row.remind_minutes)} before the start.` });
    const plain = structuredClone(embed.data);
    await nameEmbedMentions(embed, guild);
    if (embedLength(embed.data) > 5900) embed.data = plain;   // names are longer than mentions, and Discord stops at 6000

    const button = (status, label, style) => new ButtonBuilder().setCustomId(`stlib_rsvp:${row.id}:${status}`).setLabel(label).setStyle(style);
    return { embeds: [embed], components: open ? [new ActionRowBuilder().addComponents(
        button('in', row.seats && seated.length >= row.seats ? 'Join the waiting list' : 'I\'m in', ButtonStyle.Success),
        button('maybe', 'Maybe', ButtonStyle.Secondary), button('out', 'Can\'t come', ButtonStyle.Secondary),
        button('calendar', 'Add to calendar', ButtonStyle.Secondary))] : [] };
}

/** The same as it is posted, with the ping if one is set; also what the page shows before (core/post-previews/event-card.js). */
export async function eventPost(row, guild, options) {
    const role = row.ping_role_id ? guild.roles.cache.get(row.ping_role_id) : null;
    return { ...await eventMessage(row, guild, options), ...(role ? { content: `<@&${role.id}>` } : {}), allowedMentions: { parse: [], roles: role ? [role.id] : [] } };
}

/** A message that mentions these people and nobody else. */
const mentioning = (ids, text) => ({ content: `${ids.map((id) => `<@${id}>`).join(' ')}\n${text}`, allowedMentions: { parse: [], users: ids, repliedUser: false } });
const startsSoon = (row) => `${named(row)} starts ${stamp(row, 'R')}.`;
/** The reminder under the card, for the people who are in. */
export const reminderPost = (row, ids) => mentioning(ids, startsSoon(row));

/** Why a card is not there, in a sentence. `what to do` is different for a date poll (core/event-date-polls.js). */
export function whyNot(channel, err, { gone = 'Choose another one.', refused = 'Discord did not accept the card. Check the picture, then save it again.' } = {}) {
    if (!channel) return `Its channel is not on this server any more, or the bot cannot see it. ${gone}`;
    if (NO_ACCESS.includes(err?.code)) return `The bot may not post in #${channel.name}. Allow it View Channel, Send Messages and Embed Links there.`;
    return refused;
}

/** Post the card, with the ping if one is set. When it does not get through, the card that was there stays its card. Returns what went wrong, or null. */
async function post(guild, row, { db, now }) {
    const channel = await guildChannel(guild, row.channel_id);
    const card = await eventPost(row, guild, { db });
    let problem = null;
    if (!channel?.send) problem = whyNot(null);
    else {
        try {
            const message = await channel.send(card);
            row.message_id = message.id;
        } catch (err) {
            logger.info(`[EventCards] card ${row.id} not posted: ${err.message}`, { guildId: guild.id, category: 'events' });
            problem = whyNot(channel, err);
        }
    }
    await db.execute('UPDATE steam_game_nights SET message_id = ?, problem = ?, tried_at = ? WHERE id = ?', [row.message_id, problem, new Date(now), row.id]);
    return problem;
}

/** Draw the posted card again. Returns what went wrong, or null. */
export async function redraw(guild, row, { db, answers = null }) {
    if (!row.message_id) return null;
    const channel = await guildChannel(guild, row.channel_id);
    if (!channel?.messages) return whyNot(null);
    const card = await eventMessage(row, guild, { db, answers });
    try {
        await channel.messages.edit(row.message_id, card);
        return null;
    } catch (err) {
        return Number(err?.code) === UNKNOWN_MESSAGE ? DELETED : whyNot(channel, err);
    }
}

/** A message under the card of an event or a date poll. Returns what went wrong, or null. */
export async function sayUnder(guild, row, message, words) {
    const channel = await guildChannel(guild, row.channel_id);
    if (!channel?.send) return whyNot(null, null, words);
    try {
        await channel.send({ ...message, ...(row.message_id ? { reply: { messageReference: row.message_id, failIfNotExists: false } } : {}) });
        return null;
    } catch (err) {
        logger.info(`[EventCards] nothing was said under card ${row.id}: ${err.message}`, { guildId: guild.id, category: 'events' });
        return whyNot(channel, err, { refused: 'Discord did not accept the message.' });
    }
}

/** Messages under the card that mention these people and nobody else. Returns what went wrong, or null. */
export async function tell(guild, row, ids, text) {
    for (let i = 0; i < ids.length; i += 60) {   // Discord: 100 mentions and 2000 characters in a message
        const problem = await sayUnder(guild, row, mentioning(ids.slice(i, i + 60), text));
        if (problem) return problem;
    }
    return null;
}

// ── answers and seats ───────────────────────────────────────────────────────────────────────

/** Put whoever has no seat on the waiting list, and return who has got one since. Each of them is returned once. */
async function movedUp(row, answers, db) {
    const { seated, waiting } = seating(answers, row.seats);
    const mark = async (id, waited) => (await db.execute(   // the time of their answer stays: it is their place in the line
        'UPDATE steam_game_night_rsvps SET waited = ?, updated_at = updated_at WHERE night_id = ? AND discord_user_id = ? AND waited = ?', [waited, row.id, id, 1 - waited]))[0].affectedRows > 0;
    for (const { id, waited } of waiting) if (!Number(waited)) await mark(id, 1);
    const up = [];
    for (const { id, waited } of seated) if (Number(waited) && await mark(id, 0)) up.push(id);
    return up;
}

const tellMovedUp = (guild, row, ids) => tell(guild, row, ids, `A seat is free, so you are in for ${named(row)} ${stamp(row, 'R')}. If you cannot come, press "Can't come" on the card.`);

/** Somebody pressed a button on an event's card. */
export async function answerEvent(interaction, row, status, { db = pool } = {}) {
    const { guild, user } = interaction;
    await interaction.deferUpdate();
    const open = !row.closed_at;
    if (open) {
        await db.execute(
            `INSERT INTO steam_game_night_rsvps (night_id, discord_user_id, status) VALUES (?, ?, ?)
             ON DUPLICATE KEY UPDATE waited = IF(status = VALUES(status), waited, 0), status = VALUES(status)`, [row.id, user.id, status]);
    }
    const answers = await answersTo(row.id, db);
    const up = open ? await movedUp(row, answers, db) : [];
    await interaction.editReply(await eventMessage(row, guild, { db, answers }));
    const place = open && status === 'in' ? seating(answers, row.seats).waiting.findIndex((a) => a.id === user.id) : -1;
    if (place >= 0) {
        await interaction.followUp({ flags: MessageFlags.Ephemeral, content: `All seats are taken (${row.seats}). You are number ${place + 1} on the waiting list. If you get a seat, the bot mentions you here.` }).catch(() => {});
    }
    await tellMovedUp(guild, row, up.filter((id) => id !== user.id));
}

/** Somebody left the server: their answers to events that are still to come go, and their seat is free. */
export async function dropMember(guild, userId, { db = pool } = {}) {
    let rows;
    try {
        [rows] = await db.execute(
            `SELECT n.* FROM steam_game_night_rsvps r JOIN steam_game_nights n ON n.id = r.night_id
              WHERE r.discord_user_id = ? AND n.guild_id = ? AND n.title IS NOT NULL AND n.closed_at IS NULL`, [userId, guild.id]);
    } catch (err) {
        if (!notMigrated(err)) throw err;
        return;
    }
    for (const row of rows) {
        await db.execute('DELETE FROM steam_game_night_rsvps WHERE night_id = ? AND discord_user_id = ?', [row.id, userId]);
        const answers = await answersTo(row.id, db);
        const up = await movedUp(row, answers, db);
        await redraw(guild, row, { db, answers });
        await tellMovedUp(guild, row, up);
    }
}

// ── making, changing and cancelling ─────────────────────────────────────────────────────────

/** Somebody has a card posted that is not there: from here on nobody takes its row away (discardUnposted). False when the row is gone. */
const takePost = async (row, { db, now }) => (await db.execute('UPDATE steam_game_nights SET tried_at = ?, problem = NULL WHERE id = ? AND message_id IS NULL AND closed_at IS NULL', [new Date(now), row.id]))[0].affectedRows > 0;

/** Is the time for the reminder over already? Then there is none. */
const tooLate = (e, now) => !!e.remind_minutes && ms(e.starts_at) - e.remind_minutes * 60_000 <= now;

/** The row for a card that is posted right after this. Its `tried_at` keeps the minute job, in another process, from posting it as well. */
async function insert(e, { guildId, hostId, prev = null, pollId = null }, { db, now }) {
    const [made] = await db.execute(
        `INSERT IGNORE INTO steam_game_nights
            (guild_id, channel_id, host_id, title, note, image_url, seats, starts_at, remind_minutes, reminded_at, ping_role_id, repeat_rule, prev_id, tried_at${pollId ? ', poll_id' : ''})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${pollId ? ', ?' : ''})`,
        [guildId, e.channel_id, hostId, e.title, e.note, e.image_url, e.seats, e.starts_at, e.remind_minutes, tooLate(e, now) ? new Date(now) : null, e.ping_role_id, e.repeat_rule, prev, new Date(now), ...(pollId ? [pollId] : [])]);
    return made.affectedRows ? { ...e, id: made.insertId, guild_id: guildId, host_id: hostId, message_id: null, closed_at: null, cancelled: 0 } : null;
}

/** One event of this server that is not over yet, or null. */
export async function openEvent(guildId, id, db = pool) {
    const [[row]] = await db.execute('SELECT * FROM steam_game_nights WHERE id = ? AND guild_id = ? AND title IS NOT NULL AND closed_at IS NULL', [Number(id) || 0, guildId]);
    return row ?? null;
}

/** The people who said they are coming, with or without a seat. */
const coming = (answers) => answers.filter((a) => a.status === 'in').map((a) => a.id);

/** Calendars see by these two that an event is not what it was. Before migration 792 there is no calendar to tell. */
async function noteChange(id, { db, now }) {
    await db.execute('UPDATE steam_game_nights SET revision = revision + 1, changed_at = ? WHERE id = ?', [new Date(now), id]).catch((err) => { if (!notMigrated(err)) throw err; });
}

/** Whoever can make the date that was chosen is in, in the order they said so. An answer somebody gave on the event's card since stays. */
export const seatVoters = (id, { pollId, place }, db) => db.execute(
    `INSERT IGNORE INTO steam_game_night_rsvps (night_id, discord_user_id, status, updated_at)
     SELECT ?, discord_user_id, 'in', said_at FROM event_date_votes WHERE poll_id = ? AND place = ? AND can = 1`, [id, pollId, place]);

/** Tell those a poll has signed up (`voters`): who has a seat, and who waits for one. Whoever came by the event's own card knows. */
export async function tellVoters(guild, row, voters, { db }) {
    const answers = await answersTo(row.id, db);
    await movedUp(row, answers, db);
    const theirs = (list) => list.filter((a) => voters.includes(a.id));
    const all = seating(answers, row.seats), seated = theirs(all.seated), waiting = theirs(all.waiting);
    const date = `${named(row)} is on ${stamp(row, 'F')}. You said you can make it`;
    return await tell(guild, row, seated.map((a) => a.id), `${date}, so you are in. If you cannot come after all, press "Can't come" on the card.`)
        || tell(guild, row, waiting.map((a) => a.id), `${date}, but the seats are taken by those who said so before you. You are on the waiting list.`);
}

/**
 * Post a new event. Returns { row } or { error }, a sentence.
 * @param {{ pollId: number, place: number, hostId: string }} [from]  the poll it comes from (core/event-date-polls.js) and the date that was
 *        chosen: whoever can make it is on the card from the start
 */
export async function createEvent({ guild, userId, input, from = null, db = pool, now = Date.now() }) {
    const { event, error } = cleanEvent(input, { now });
    const refused = error || await refusePostChange(guild, userId, { was: null, now: asPost(event) });
    if (refused) return { error: refused };
    const row = await insert(event, { guildId: guild.id, hostId: from?.hostId ?? userId, pollId: from?.pollId }, { db, now });
    if (!row) return { error: from ? 'A date has been chosen already.' : 'The event could not be saved. Try again in a moment.' };
    if (from) await seatVoters(row.id, from, db);
    const problem = await post(guild, row, { db, now });
    if (!problem) return { row, late: tooLate(row, now) };
    if (from) await db.execute('DELETE FROM steam_game_night_rsvps WHERE night_id = ?', [row.id]);
    await db.execute('DELETE FROM steam_game_nights WHERE id = ? AND message_id IS NULL', [row.id]);
    return { error: problem };
}

/**
 * Change an event; the ones after it follow. In another channel the card is posted again, and the answers stay.
 * @param {{ tellThem?: boolean }} what  tellThem: say it under the card to those who are in when the start moves
 */
export async function editEvent({ guild, userId, id, input, tellThem = false, db = pool, now = Date.now() }) {
    const was = await openEvent(guild.id, id, db);
    if (!was) return { error: OVER };
    const { event, error } = cleanEvent(input, { was, now });
    const refused = error || await refusePostChange(guild, userId, { was: asPost(was), now: asPost(event) });
    if (refused) return { error: refused };
    const answers = await answersTo(was.id, db);
    const taken = seating(answers, was.seats).seated.length;
    if (event.seats && event.seats < taken) return { error: `${taken} ${taken === 1 ? 'person has' : 'people have'} a seat already, so there cannot be fewer seats than that.` };
    const moved = ms(event.starts_at) !== ms(was.starts_at);
    const reminded = moved || event.remind_minutes !== was.remind_minutes ? (tooLate(event, now) ? new Date(now) : null) : was.reminded_at;
    const [saved] = await db.execute(
        `UPDATE steam_game_nights SET channel_id = ?, title = ?, note = ?, image_url = ?, seats = ?, starts_at = ?, remind_minutes = ?, reminded_at = ?, ping_role_id = ?, repeat_rule = ?, problem = NULL
          WHERE id = ? AND closed_at IS NULL`,
        [event.channel_id, event.title, event.note, event.image_url, event.seats, event.starts_at, event.remind_minutes, reminded, event.ping_role_id, event.repeat_rule, was.id]);
    if (!saved.affectedRows) return { error: OVER };
    await noteChange(was.id, { db, now });
    const row = { ...was, ...event, reminded_at: reminded };
    let problem;
    if (event.channel_id === was.channel_id && was.message_id) {
        problem = await redraw(guild, row, { db, answers });
        if (problem) await db.execute('UPDATE steam_game_nights SET problem = ? WHERE id = ?', [problem, row.id]);
    } else {
        if (!was.message_id && !await takePost(was, { db, now })) return { error: OVER };
        row.message_id = null;
        problem = await post(guild, row, { db, now });
        if (was.message_id && !problem) await (await guildChannel(guild, was.channel_id))?.messages.delete(was.message_id).catch(() => {});
        else if (was.message_id) {
            Object.assign(row, { channel_id: was.channel_id, message_id: was.message_id });
            await db.execute('UPDATE steam_game_nights SET channel_id = ?, message_id = ?, problem = NULL WHERE id = ?', [row.channel_id, row.message_id, row.id]);
            await redraw(guild, row, { db, answers });
            problem = `The card stays where it was. ${problem}`;
        }
    }
    await tellMovedUp(guild, row, await movedUp(row, answers, db));
    if (moved && tellThem) await tell(guild, row, coming(answers), `${named(row)} has a new time: ${stamp(row, 'F')} (${stamp(row, 'R')}).`);
    if (was.image_url !== event.image_url) void discardReplacedUpload(was.image_url, event.image_url, { db });   // unless an earlier card shows it
    return { row, problem, late: !!reminded && tooLate(event, now) };
}

/** Post the card once more, for one that was deleted in Discord or never got through. */
export async function repostEvent({ guild, userId, id, db = pool, now = Date.now() }) {
    const row = await openEvent(guild.id, id, db);
    if (!row) return { error: OVER };
    const refused = await refusePostChange(guild, userId, { was: null, now: asPost(row) });
    if (refused) return { error: refused };
    const old = row.message_id;
    if (!old && !await takePost(row, { db, now })) return { error: OVER };
    const problem = await post(guild, row, { db, now });
    if (problem) return { error: problem };
    if (old) await (await guildChannel(guild, row.channel_id))?.messages.delete(old).catch(() => {});
    if (!tooLate(row, now)) await db.execute('UPDATE steam_game_nights SET reminded_at = NULL WHERE id = ?', [row.id]);
    return { row };
}

/** Post the card for the next time. Returns its row, or null when there is none to post or it is there already. */
async function openNext(guild, row, { db, now }) {
    const rule = parseRule(row.repeat_rule);
    if (!rule) return null;
    const next = await insert({ ...row, starts_at: new Date(nextOccurrenceAfter(rule, Math.max(now, ms(row.starts_at))).startMs) },
        { guildId: row.guild_id, hostId: row.host_id, prev: row.id }, { db, now });
    if (next) await post(guild, next, { db, now });   // when that fails, the minute job tries again and the page says why
    return next;
}

/**
 * Cancel an event. One that repeats goes on with its next date, unless `all`.
 * @param {{ tellThem?: boolean }} what  tellThem: say it under the card to those who were in
 */
export async function cancelEvent({ guild, id, all = false, tellThem = true, db = pool, now = Date.now() }) {
    const row = await openEvent(guild.id, id, db);
    if (!row) return { error: OVER };
    const next = all ? null : await openNext(guild, row, { db, now });
    const [claim] = await db.execute('UPDATE steam_game_nights SET closed_at = ?, cancelled = 1 WHERE id = ? AND closed_at IS NULL', [new Date(now), row.id]);
    if (!claim.affectedRows) return { error: OVER };
    await noteChange(row.id, { db, now });
    Object.assign(row, { closed_at: new Date(now), cancelled: 1 });
    const answers = await answersTo(row.id, db);
    await redraw(guild, row, { db, answers });
    if (tellThem) await tell(guild, row, coming(answers), `${named(row)} on ${stamp(row, 'F')} is cancelled.`);
    return { row, next };
}

/** The events of a server that are still to come, with who answered (seating), the nearest first. */
export async function listEvents(guildId, { db = pool } = {}) {
    const [rows] = await db.execute('SELECT * FROM steam_game_nights WHERE guild_id = ? AND title IS NOT NULL AND closed_at IS NULL ORDER BY starts_at, id', [guildId]);
    if (!rows.length) return [];
    const [answers] = await db.query('SELECT night_id, discord_user_id AS id, status FROM steam_game_night_rsvps WHERE night_id IN (?) ORDER BY updated_at, discord_user_id', [rows.map((r) => r.id)]);
    return rows.map((row) => ({ ...row, ...seating(answers.filter((a) => a.night_id === row.id), row.seats) }));
}

// ── what is due ─────────────────────────────────────────────────────────────────────────────

/** Was the card deleted in Discord? Throws when Discord does not say. */
export async function isDeleted(guild, row) {
    try {
        const channel = await guild.channels.fetch(row.channel_id);
        await channel.messages.fetch({ message: row.message_id, force: true });
        return false;
    } catch (err) {
        if (Number(err?.code) === UNKNOWN_MESSAGE) return true;
        if (isChannelGone(err) || NO_ACCESS.includes(err?.code)) return false;
        throw err;
    }
}

/** Say it on the page when a card was deleted: looks at the ones that come first, and does not wait long for Discord. */
export async function markDeleted(guild, events, { most = 10, waitMs = 2000 } = {}) {
    const look = events.filter((e) => e.message_id && !e.problem).slice(0, most).map(async (e) => { if (await isDeleted(guild, e).catch(() => false)) e.problem = DELETED; });
    let timer;
    await Promise.race([Promise.all(look), new Promise((done) => { timer = setTimeout(done, waitMs); })]);
    clearTimeout(timer);
    return events;
}

async function remind(guild, row, { db, now }) {
    const deleted = await isDeleted(guild, row);   // then nobody can see what they are reminded of
    const [claim] = await db.execute('UPDATE steam_game_nights SET reminded_at = ?, problem = ? WHERE id = ? AND reminded_at IS NULL', [new Date(now), deleted ? DELETED : row.problem, row.id]);
    if (!claim.affectedRows || deleted) return;
    const answers = await answersTo(row.id, db);
    await movedUp(row, answers, db);   // whoever got a seat a moment ago reads it here
    const problem = await tell(guild, row, seating(answers, row.seats).seated.map((a) => a.id), startsSoon(row));
    if (problem) await db.execute('UPDATE steam_game_nights SET problem = ? WHERE id = ?', [`The reminder was not posted. ${problem}`, row.id]);
}

async function close(guild, row, { db, now }) {
    // A card somebody deleted is an event that does not take place, and nothing comes after it.
    if (row.repeat_rule && !(row.message_id && await isDeleted(guild, row))) await openNext(guild, row, { db, now });
    const [claim] = await db.execute('UPDATE steam_game_nights SET closed_at = ? WHERE id = ? AND closed_at IS NULL', [new Date(now), row.id]);
    if (claim.affectedRows) await redraw(guild, { ...row, closed_at: new Date(now) }, { db });
}

/** A card is posted once more: until that is done, nobody takes its row away (discardUnposted). */
const claimPost = async (row, { db, now }) => (await db.execute(
    'UPDATE steam_game_nights SET tried_at = ?, problem = NULL WHERE id = ? AND message_id IS NULL AND closed_at IS NULL AND (tried_at IS NULL OR tried_at <= ?)',
    [new Date(now), row.id, new Date(now - TRY_AGAIN)]))[0].affectedRows > 0;

/** Take away the event of a poll whose card never got through, unless it is just being posted. */
export async function discardUnposted(pollId, { db, now }) {
    const [[row]] = await db.execute('SELECT id FROM steam_game_nights WHERE poll_id = ? AND message_id IS NULL', [pollId]);
    if (!row) return;
    const [gone] = await db.execute('DELETE FROM steam_game_nights WHERE id = ? AND message_id IS NULL AND (problem IS NOT NULL OR tried_at IS NULL OR tried_at <= ?)', [row.id, new Date(now - 2 * 60_000)]);
    if (gone.affectedRows) await db.execute('DELETE FROM steam_game_night_rsvps WHERE night_id = ?', [row.id]);
}

/** Send the reminders that are due, post the cards that did not get through, and close what is over. */
export async function runEventCards({ db = pool, botManager = globalThis.botManager, now = Date.now() } = {}) {
    let due;
    try {
        [due] = await db.execute(
            `SELECT * FROM steam_game_nights
              WHERE closed_at IS NULL AND title IS NOT NULL
                AND (starts_at <= ? OR (message_id IS NULL AND (tried_at IS NULL OR tried_at <= ?))
                     OR (reminded_at IS NULL AND remind_minutes IS NOT NULL AND starts_at > ? AND starts_at - INTERVAL remind_minutes MINUTE <= ?))
              ORDER BY starts_at`,
            [new Date(now - CLOSES_AFTER), new Date(now - TRY_AGAIN), new Date(now), new Date(now)]);
    } catch (err) {
        if (!notMigrated(err)) throw err;
        return;
    }
    for (const row of due) {
        try {
            const guild = botManager?.getClientForGuild?.(row.guild_id)?.guilds?.cache?.get(row.guild_id);
            if (!guild) continue;   // its bot is not connected: the next minute tries again
            if (ms(row.starts_at) <= now - CLOSES_AFTER) await close(guild, row, { db, now });
            else if (!row.message_id) { if (ms(row.starts_at) > now && await claimPost(row, { db, now })) await post(guild, row, { db, now }); } else await remind(guild, row, { db, now });
        } catch (err) {
            logger.warn(`[EventCards] card ${row.id}: ${err.message}`, { guildId: row.guild_id, category: 'events' });
        }
    }
}
