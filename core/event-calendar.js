/**
 * The events of a server (core/event-cards.js) for calendar apps. Two ways, both from us to the calendar and never back:
 *
 *   one event     "Add to calendar" on its card: a file and a link for Google Calendar, which only the person who asked sees
 *   all of them   a secret address, off until somebody makes it on the dashboard (page event-reminders). A calendar app that knows it
 *                 reads the server's events there by itself (dashboard/routes/public/event-calendar.js). A new address, or switching it
 *                 off, ends the old one at once
 *
 * The format is iCalendar (RFC 5545). Each row is one VEVENT, a date of an event that repeats too: the next one is in here as soon as its
 * card is posted, and the text says how often it repeats. Nobody's name is in here: not the host, not who comes, and a mention in the text
 * of an event is taken out. An event has no end, so calendars get one hour.
 */
import crypto from 'node:crypto';
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import pool from '../utils/db.js';
import { lookupHash, openSecret, sealSecret } from '../utils/secret-field.js';
import { notMigrated, repeatText } from './event-cards.js';

const HOUR = 3_600_000, DAY = 24 * HOUR;
const PAST_DAYS = 30, MOST = 1000;
const URL_MAX = 512;   // Discord, for the link of a button
const DOMAIN = 'certifriedmultitool.com';
const TOKEN = /^[0-9a-f]{48}$/;
const base = () => (process.env.DASHBOARD_URL || `https://${DOMAIN}`).replace(/\/+$/, '');

// ── the format ──────────────────────────────────────────────────────────────────────────────

/** 2027-01-15T19:00:00.000Z -> 20270115T190000Z */
const utc = (value) => `${new Date(value).toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
// eslint-disable-next-line no-control-regex
const escapeText = (text) => String(text).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/[\\;,]/g, '\\$&').replace(/\n/g, '\\n');

/** A line has at most 75 bytes and goes on in the next one after a space. No character is cut in two. */
export function fold(line) {
    const parts = [''];
    let bytes = 0;
    for (const char of line) {
        const size = Buffer.byteLength(char);
        if (bytes + size > 75) { parts.push(' '); bytes = 1; }
        parts[parts.length - 1] += char;
        bytes += size;
    }
    return parts.join('\r\n');
}

/** What Discord draws and a calendar does not. A mentioned person has no name here. */
const plain = (text) => String(text ?? '').toWellFormed()
    .replace(/<@!?\d+>/g, '@member').replace(/<@&\d+>/g, '@role').replace(/<#\d+>/g, '#channel').replace(/<a?(:\w+:)\d+>/g, '$1')
    .replace(/<t:(\d{1,11})(?::\w)?>/g, (_, s) => `${new Date(s * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`);
const linkTo = (row) => (row.message_id ? `https://discord.com/channels/${row.guild_id}/${row.channel_id}/${row.message_id}` : null);

function vevent(row) {
    const cancelled = !!Number(row.cancelled), changed = utc(row.changed_at ?? row.created_at);
    const repeats = !cancelled && repeatText(row.repeat_rule);
    const about = [plain(row.note), repeats && `Repeats: ${repeats}. The next date is added when its card is posted.`].filter(Boolean).join('\n\n');
    return [
        'BEGIN:VEVENT', `UID:event-${row.id}@${DOMAIN}`, `DTSTAMP:${changed}`, `CREATED:${utc(row.created_at)}`, `LAST-MODIFIED:${changed}`, `SEQUENCE:${Number(row.revision) || 0}`,
        `DTSTART:${utc(row.starts_at)}`, `DTEND:${utc(new Date(row.starts_at).getTime() + HOUR)}`,
        `SUMMARY:${escapeText(`${cancelled ? 'Cancelled: ' : ''}${plain(row.title)}`)}`,
        about && `DESCRIPTION:${escapeText(about)}`,
        linkTo(row) && `URL:${linkTo(row)}`,
        `STATUS:${cancelled ? 'CANCELLED' : 'CONFIRMED'}`, 'END:VEVENT',
    ].filter(Boolean);
}

/** A calendar with these rows of steam_game_nights in it. `name`: for one that is read again and again. */
export function calendarText(rows, name = null) {
    const lines = [
        'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//CertiFried//Server events//EN', 'CALSCALE:GREGORIAN',
        ...(name ? [`X-WR-CALNAME:${escapeText(name.toWellFormed())}`, 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'] : []),
        ...rows.flatMap(vevent), 'END:VCALENDAR',
    ];
    return `${lines.map(fold).join('\r\n')}\r\n`;
}

// ── one event ───────────────────────────────────────────────────────────────────────────────

/** Google Calendar with the event filled in, for the person to save. As much of the title as a button's link has room for. */
export function googleEventUrl(row) {
    const start = new Date(row.starts_at).getTime(), details = linkTo(row);
    const link = (title) => `https://calendar.google.com/calendar/render?${new URLSearchParams({ action: 'TEMPLATE', text: title, dates: `${utc(start)}/${utc(start + HOUR)}`, ...(details ? { details } : {}) })}`;
    const title = [...plain(row.title)];
    while (link(title.join('')).length > URL_MAX) title.pop();
    return link(title.join(''));
}

/** Somebody pressed "Add to calendar" on a card. */
export async function offerEvent(interaction, row) {
    if (row.closed_at) return interaction.reply({ content: 'That event is over.', flags: MessageFlags.Ephemeral });
    return interaction.reply({
        flags: MessageFlags.Ephemeral,
        content: 'Open the file to add the event to your calendar, or use the button for Google Calendar. It is a copy: when the event changes, your calendar does not.',
        files: [new AttachmentBuilder(Buffer.from(calendarText([row])), { name: 'event.ics' })],
        components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Google Calendar').setURL(googleEventUrl(row)))],
    });
}

// ── all of them ─────────────────────────────────────────────────────────────────────────────

/** The addresses for one secret: to copy, for the calendar app of this device, and for Google Calendar. */
function linksOf(token) {
    const url = `${base()}/calendar/${token}.ics`, webcal = url.replace(/^https?:/, 'webcal:');
    return { url, webcal, google: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}` };
}

/** The calendar of a server: { url, webcal, google }, or null when it is off. */
export async function calendarLink(guildId, { db = pool } = {}) {
    const [[row]] = await db.execute('SELECT token FROM event_calendar_links WHERE guild_id = ?', [guildId]);
    return row ? linksOf(await openSecret(row.token)) : null;
}

/** Switch it on, or give it a new address: the one before stops working. */
export async function newCalendarLink(guildId, { db = pool } = {}) {
    const token = crypto.randomBytes(24).toString('hex');
    await db.execute(
        `INSERT INTO event_calendar_links (guild_id, token, token_hash) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE token = VALUES(token), token_hash = VALUES(token_hash), created_at = CURRENT_TIMESTAMP`,
        [guildId, await sealSecret(token), lookupHash(token)]);
    return linksOf(token);
}

/** Switch it off: the address stops working. */
export async function dropCalendarLink(guildId, { db = pool } = {}) {
    await db.execute('DELETE FROM event_calendar_links WHERE guild_id = ?', [guildId]);
}

/**
 * What a calendar app gets for a secret: the events to come and those of the last 30 days, or null when there is no such calendar or the bot has
 * left that server.
 * @param {{ nameOf?: (guildId: string) => string|null }} options  nameOf: the name of a server
 */
export async function calendarFor(token, { nameOf = () => null, db = pool, now = Date.now() } = {}) {
    if (!TOKEN.test(token)) return null;
    let link, rows;
    try {
        [[link]] = await db.execute('SELECT guild_id FROM event_calendar_links WHERE token_hash = ?', [lookupHash(token)]);
        if (!link) return null;
        const [[server]] = await db.execute('SELECT left_at FROM guilds WHERE guild_id = ?', [link.guild_id]);
        if (server?.left_at) return null;   // the bot is not there any more; the address works again when it comes back
        [rows] = await db.execute(
            `SELECT id, guild_id, channel_id, message_id, title, note, starts_at, repeat_rule, cancelled, revision, changed_at, created_at FROM steam_game_nights
              WHERE guild_id = ? AND title IS NOT NULL AND starts_at > ? ORDER BY starts_at DESC, id DESC LIMIT ${MOST}`, [link.guild_id, new Date(now - PAST_DAYS * DAY)]);
    } catch (err) {
        if (!notMigrated(err)) throw err;
        return null;
    }
    const name = nameOf(link.guild_id);
    return calendarText([...rows].reverse(), name ? `${name} events` : 'Server events');
}
