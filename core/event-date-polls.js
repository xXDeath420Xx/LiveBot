/**
 * Date polls: a card with several dates, on which people mark every one they can make, until somebody chooses one (migration 792).
 *
 * The chosen date becomes a normal event through createEvent() in core/event-cards.js, so seats, reminders and repeats are what they are
 * there. Whoever said they can make it is in from the start and is told so once: they answered the question already, and the card's
 * "Can't come" takes them out again. steam_game_nights.poll_id says which event came from which poll; it is unique, so there is one event
 * however often and by whomever a date is chosen, also when the bot stops halfway (runDatePolls() finishes it).
 *
 * While somebody chooses (choosing_at), nobody votes: the votes are handed over then, and a vote after that would count nowhere. Whoever is
 * mentioned is mentioned once: host_told_at and voters_told_at are written just before the message goes out.
 *
 * Nobody but a person ever chooses. When voting closes, the host is told the best dates under the card; when the last date has passed
 * and nobody chose, the card says so. The dashboard (page event-reminders, API dashboard/routes/api/features/event-cards.js),
 * /schedule signup find-date and the card itself (evdate_* in interactions/buttons/event_dates.js) all go through this file.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, StringSelectMenuBuilder, escapeMarkdown } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { guildChannel } from '../utils/guild-channel.js';
import { formatTimeInZone } from '../utils/guild-timezone.js';
import { mentionNames } from './embed-user-names.js';
import { DELETED, cleanWords, createEvent, discardUnposted, isDeleted, notMigrated, redraw, sayUnder, seatVoters, startOf, tellVoters, whyNot } from './event-cards.js';
import { themeColor } from './guild-theme.js';
import { isValidTimeZone } from './recurrence-rule.js';
import { liveMember, refusePostChange } from './staff-rights.js';

/** Discord shows at most 25 choices in one menu, and a menu is the only way to mark several at once. */
export const DATES = Object.freeze({ min: 2, max: 25 });
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const TRY_AGAIN = 15 * MINUTE;      // a card that could not be posted
const CHOOSING = 2 * MINUTE;        // somebody chose, and the bot stopped before it was done
const UNKNOWN_MESSAGE = 10008;
const TEXT_MAX = 4000;              // Discord takes 4096 characters
const OVER = 'That poll is over, or somebody deleted it.';
const CLOSED = 'Voting is closed.', BUSY = 'A date is being chosen right now. Try again in a moment.';
const WORDS = Object.freeze({ gone: 'Choose the date on the dashboard, where you can pick another channel.', refused: 'Discord did not accept the card. Check the title and the details.' });

const ms = (value) => (value ? new Date(value).getTime() : 0);
const stamp = (at, style = 'F') => `<t:${Math.floor(at / 1000)}:${style}>`;
const named = (poll) => `**${escapeMarkdown(poll.title)}**`;
const linkTo = (row) => `https://discord.com/channels/${row.guild_id}/${row.channel_id}/${row.message_id}`;
/** The dates of a poll, in milliseconds. A date is known by its place in this list, which never changes. */
export const datesOf = (poll) => JSON.parse(poll.dates).map((s) => s * 1000);
/** "1. Fri, Jan 15, 2027, 20:00" for a menu, where Discord cannot draw a time as each reader's own. */
export const labelOf = (at, i, zone) => `${i + 1}. ${formatTimeInZone(new Date(at), zone, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`;

// ── what somebody typed ─────────────────────────────────────────────────────────────────────

/**
 * Check a poll before it is posted.
 * @param {{ title, dates: string[]|string, timezone?, closes?, channel_id, note?, ping_role_id? }} input
 *        dates: each as the start of an event (core/event-cards.js); a string has one on each line, or commas between them
 */
export function cleanPoll(input, { now = Date.now() } = {}) {
    const { words, error } = cleanWords(input, 'A poll');
    if (error) return { error };
    const zone = isValidTimeZone(input.timezone) ? input.timezone : 'UTC';
    const typed = (Array.isArray(input.dates) ? input.dates : String(input.dates ?? '').split(/[\n,;]/)).map((d) => String(d ?? '').trim()).filter(Boolean);
    const full = { error: `One card has room for ${DATES.max} dates, because Discord shows no more in one menu.` };
    if (typed.length > 4 * DATES.max) return full;
    const dates = new Set();
    for (const [i, text] of typed.entries()) {
        const at = startOf(text, zone)?.getTime();
        if (!at) return { error: `Date ${i + 1} cannot be read. Write it as 2027-01-15 20:00 (year-month-day hour:minute).` };
        if (at <= now) return { error: `Date ${i + 1} is in the past.` };
        dates.add(at);
    }
    if (dates.size < DATES.min) return { error: 'Give at least two different dates to choose from.' };
    if (dates.size > DATES.max) return full;
    const list = [...dates].sort((a, b) => a - b);
    const last = list.at(-1);
    // Without a time of its own: an hour before the first date, so that every date can still be chosen; halfway there when that is very soon.
    let closes = Math.max(list[0] - HOUR, Math.floor((now + list[0]) / 2000) * 1000);
    if (String(input.closes ?? '').trim()) {
        closes = startOf(String(input.closes).trim(), zone)?.getTime();
        if (!closes) return { error: 'Write when voting closes as 2027-01-15 20:00 (year-month-day hour:minute).' };
        if (closes <= now) return { error: 'The time when voting closes is in the past.' };
        if (closes >= last) return { error: 'Voting has to close before the last date.' };
    }
    return { poll: { ...words, timezone: zone, dates: JSON.stringify(list.map((at) => at / 1000)), last_at: new Date(last), closes_at: new Date(closes) } };
}

/** What decides what is posted, for the rights of whoever saves it (core/staff-rights.js). */
const asPost = (p) => ({ on: true, role: p.ping_role_id, channel: p.channel_id, title: p.title, note: p.note, dates: p.dates });

// ── votes ───────────────────────────────────────────────────────────────────────────────────

/** One row for each date somebody was asked about: { id, place, can }, in the order in which they said yes or no to it. */
const votesOf = async (id, db) => (await db.execute('SELECT discord_user_id AS id, place, can FROM event_date_votes WHERE poll_id = ? ORDER BY said_at, discord_user_id', [id]))[0];
const ids = (votes) => [...new Set(votes.map((v) => v.id))];
/** Who voted, and can make none of the dates. */
const noneOf = (votes) => { const some = new Set(votes.filter((v) => Number(v.can)).map((v) => v.id)); return ids(votes).filter((id) => !some.has(id)); };

/** Each date with who can make it, in the order they said so. */
export const tally = (poll, votes) => datesOf(poll).map((at, i) => ({ i, at, who: votes.filter((v) => Number(v.can) && Number(v.place) === i).map((v) => v.id) }));

/** The dates most people can make, of those still to come: several when they are level, none when nobody marked one. */
export function bestOf(poll, votes, now = Date.now()) {
    const open = tally(poll, votes).filter((d) => d.at > now);
    const most = Math.max(0, ...open.map((d) => d.who.length));
    return most ? open.filter((d) => d.who.length === most) : [];
}

// ── the card ────────────────────────────────────────────────────────────────────────────────

const SHOWN = 12;   // names for one date; there is seldom room for more

/** As many names as fit in `room`, and how many more there are. */
function people(ids, names, room) {
    let text = '';
    for (const [i, id] of ids.entries()) {
        const next = `${text && ', '}${names[id] ? escapeMarkdown(names[id]) : `<@${id}>`}`;
        if (i >= SHOWN || text.length + next.length > room - 15) return text ? `${text} and ${ids.length - i} more` : '';
        text += next;
    }
    return text;
}

/** The message for a poll. `event`: what was made of it. */
export async function pollMessage(poll, guild, { db = pool, votes = null, event = null, now = Date.now() } = {}) {
    const made = event?.message_id ? event : null;   // one that was never posted is no event for anybody
    const all = votes ?? await votesOf(poll.id, db);
    const dates = tally(poll, all), none = noneOf(all);
    const names = await mentionNames(guild, new Set([poll.host_id, ...dates.flatMap((d) => d.who.slice(0, SHOWN)), ...none.slice(0, SHOWN)]));
    const over = !!poll.closed_at, voting = !over && !poll.stopped_at, cancelled = !!Number(poll.cancelled);
    const intro = [poll.note, voting ? 'Mark every date you can make in the menu below. You can change it until voting closes.' : null].filter(Boolean).join('\n\n');
    const room = Math.floor((TEXT_MAX - intro.length) / dates.length);
    const lines = dates.map((d) => {
        const head = `**${d.i + 1}.** ${stamp(d.at)}${!over && d.at <= now ? ' (in the past)' : ''}\n${d.who.length ? `**${d.who.length} can**` : 'Nobody yet'}`;
        const who = people(d.who, names, room - head.length - 4);
        return who ? `${head}: ${who}` : head;
    });
    const embed = new EmbedBuilder()
        .setColor(themeColor(poll.guild_id, cancelled ? 'danger' : 'primary'))
        .setTitle(`${cancelled ? 'Cancelled: ' : ''}${poll.title}`)
        .setDescription([intro, ...lines].filter(Boolean).join('\n\n'));
    if (made) embed.addFields({ name: 'The date is chosen', value: `${stamp(ms(made.starts_at))}\n[Open the event](${linkTo(made)})` });
    embed.addFields({ name: 'Host', value: names[poll.host_id] ? escapeMarkdown(names[poll.host_id]) : `<@${poll.host_id}>`, inline: true });
    if (voting) embed.addFields({ name: 'Voting closes', value: `${stamp(ms(poll.closes_at))} (${stamp(ms(poll.closes_at), 'R')})`, inline: true });
    if (none.length) embed.addFields({ name: `None of the dates work (${none.length})`, value: people(none, names, 900) });
    if (over && !made && !cancelled) embed.setFooter({ text: event ? 'A date was chosen, but the event could not be posted.' : 'No date was chosen in time.' });
    else if (!over && !voting) embed.setFooter({ text: 'Voting is closed. The host chooses the date.' });

    const components = [];
    if (voting) {
        components.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`evdate_vote:${poll.id}`).setPlaceholder('Every date you can make')
            .setMinValues(1).setMaxValues(dates.length)
            .addOptions(dates.map((d) => ({ label: labelOf(d.at, d.i, poll.timezone), value: String(d.i), description: `Time in ${poll.timezone}` })))));
    }
    if (!over) {
        const row = new ActionRowBuilder();
        if (voting) row.addComponents(new ButtonBuilder().setCustomId(`evdate_none:${poll.id}`).setLabel('None of them work').setStyle(ButtonStyle.Secondary));
        components.push(row.addComponents(new ButtonBuilder().setCustomId(`evdate_choose:${poll.id}`).setLabel('Choose a date').setStyle(voting ? ButtonStyle.Secondary : ButtonStyle.Primary)));
    }
    return { embeds: [embed], components };
}

/** The same as it is posted, with the ping if one is set; also what the page shows before (core/post-previews/event-dates.js). */
export async function pollPost(poll, guild, options) {
    const role = poll.ping_role_id ? guild.roles.cache.get(poll.ping_role_id) : null;
    return { ...await pollMessage(poll, guild, options), ...(role ? { content: `<@&${role.id}>` } : {}), allowedMentions: { parse: [], roles: role ? [role.id] : [] } };
}

/** What the host reads under the card when voting closes. */
export function closingPost(poll, votes, { hostIsHere = true, now = Date.now() } = {}) {
    const best = bestOf(poll, votes, now), of = `${best[0]?.who.length} of ${ids(votes).length} who voted`;
    const found = !votes.length ? 'Nobody voted.' : !best.length ? 'Nobody can make a date that is still to come.'
        : best.length === 1 ? `The best date is ${stamp(best[0].at)}: ${of} can make it.`
            : `${best.length} dates are level, ${of} can make each of them:\n${best.map((d) => `- ${stamp(d.at)}`).join('\n')}`;
    const choose = hostIsHere ? 'Press "Choose a date" on the card, or choose on the dashboard.' : 'The host is not on this server any more. Somebody who may manage events can press "Choose a date" on the card.';
    return {
        content: `${hostIsHere ? `<@${poll.host_id}>\n` : ''}Voting for ${named(poll)} is closed. ${found}\n${choose} Nothing is planned until then.`,
        allowedMentions: { parse: [], users: hostIsHere ? [poll.host_id] : [], repliedUser: false },
    };
}

const eventFrom = async (id, db) => (await db.execute('SELECT * FROM steam_game_nights WHERE poll_id = ?', [id]))[0][0] ?? null;

/** Post the card, with the ping if one is set. Returns what went wrong, or null. */
async function post(guild, poll, { db, now }) {
    const channel = await guildChannel(guild, poll.channel_id);
    let problem = null;
    if (!channel?.send) problem = whyNot(null, null, WORDS);
    else {
        const card = await pollPost(poll, guild, { db, now });
        try {
            poll.message_id = (await channel.send(card)).id;
        } catch (err) {
            logger.info(`[EventDates] poll ${poll.id} not posted: ${err.message}`, { guildId: guild.id, category: 'events' });
            problem = whyNot(channel, err, WORDS);
        }
    }
    await db.execute('UPDATE event_date_polls SET message_id = ?, problem = ?, tried_at = ? WHERE id = ?', [poll.message_id, problem, new Date(now), poll.id]);
    return problem;
}

const readPoll = async (guild, id, db) => (await db.execute('SELECT * FROM event_date_polls WHERE id = ? AND guild_id = ?', [id, guild.id]))[0][0] ?? null;
const stateOf = (poll) => [ms(poll.stopped_at), ms(poll.closed_at), poll.message_id].join();

async function draw(guild, id, { db, now }) {
    let poll = await readPoll(guild, id, db);
    if (!poll?.message_id) return null;
    const channel = await guildChannel(guild, poll.channel_id);
    if (!channel?.messages) return whyNot(null, null, WORDS);
    let card;
    for (let again = 3; again; again--) {   // names can take a second, and the dashboard may close the poll in the meantime
        card = await pollMessage(poll, guild, { db, now, event: poll.closed_at ? await eventFrom(id, db) : null });
        const then = await readPoll(guild, id, db);
        if (!then?.message_id) return null;
        if (stateOf(then) === stateOf(poll)) break;
        poll = then;
    }
    try {
        await channel.messages.edit(poll.message_id, card);
        return null;
    } catch (err) {
        return Number(err?.code) === UNKNOWN_MESSAGE ? DELETED : whyNot(channel, err, WORDS);
    }
}

const drawing = new Map();   // poll -> { last, waiting }
/**
 * Draw the posted card again. One after the other for each card, and each reads the votes when its turn comes: when many people vote at
 * once, the last drawing has all of them, and whoever comes while one is waiting shares it. Returns what went wrong, or null.
 */
export function redrawPoll(guild, id, { db = pool, now = Date.now() } = {}) {
    const line = drawing.get(id) ?? { last: Promise.resolve(), waiting: null };
    if (line.waiting) return line.waiting;
    drawing.set(id, line);
    const turn = line.last.then(() => { line.waiting = null; return draw(guild, id, { db, now }); });
    line.waiting = turn;
    line.last = turn.catch(() => {}).then(() => { if (!line.waiting) drawing.delete(id); });
    return turn;
}

// ── making, voting, choosing and cancelling ─────────────────────────────────────────────────

/** One poll of this server that is not over yet, or null. */
export async function openPoll(guildId, id, db = pool) {
    const [[poll]] = await db.execute('SELECT * FROM event_date_polls WHERE id = ? AND guild_id = ? AND closed_at IS NULL', [Number(id) || 0, guildId]);
    return poll ?? null;
}

/** Post a new poll. Returns { row } or { error }, a sentence. */
export async function createPoll({ guild, userId, input, db = pool, now = Date.now() }) {
    const { poll, error } = cleanPoll(input, { now });
    const refused = error || await refusePostChange(guild, userId, { was: null, now: asPost(poll) });
    if (refused) return { error: refused };
    const [made] = await db.execute(
        `INSERT INTO event_date_polls (guild_id, channel_id, host_id, title, note, ping_role_id, timezone, dates, last_at, closes_at, tried_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [guild.id, poll.channel_id, userId, poll.title, poll.note, poll.ping_role_id, poll.timezone, poll.dates, poll.last_at, poll.closes_at, new Date(now)]);
    const row = { ...poll, id: made.insertId, guild_id: guild.id, host_id: userId, message_id: null, stopped_at: null, closed_at: null, cancelled: 0 };
    const problem = await post(guild, row, { db, now });
    if (!problem) return { row };
    await db.execute('DELETE FROM event_date_polls WHERE id = ? AND message_id IS NULL', [row.id]);
    return { error: problem };
}

/** Two that write for the same poll at once can meet in the database: one of them then goes once more. */
async function writeVote(db, sql, values) {
    for (let left = 3; ; left--) {
        try { return (await db.execute(sql, values))[0].affectedRows; } catch (err) { if (err?.code !== 'ER_LOCK_DEADLOCK' || !left) throw err; }
    }
}

/**
 * Somebody marks the dates they can make: places in the list, none for "none of them work". It replaces what they said before; a date they
 * said yes to already keeps its time. Everything is one statement that holds the poll: it is written before a date is chosen, and counts,
 * or it is refused.
 * @returns {{ dates: number[] } | { error: string }}  the dates that are saved for them
 */
export async function vote({ guild, userId, id, places, db = pool, now = Date.now() }) {
    const poll = await openPoll(guild.id, id, db);
    if (!poll) return { error: CLOSED };
    const dates = datesOf(poll), wanted = new Set(places.map(Number));
    const saved = await writeVote(db,
        `INSERT INTO event_date_votes (poll_id, discord_user_id, place, can)
         SELECT p.id, ?, d.nr, d.says FROM event_date_polls p JOIN (${dates.map((_, i) => `SELECT ${i} AS nr, ${wanted.has(i) ? 1 : 0} AS says`).join(' UNION ALL ')}) d
          WHERE p.id = ? AND p.closed_at IS NULL AND p.stopped_at IS NULL AND p.closes_at > ? AND (p.choosing_at IS NULL OR p.choosing_at <= ?)
            AND NOT EXISTS (SELECT 1 FROM steam_game_nights n WHERE n.poll_id = p.id) FOR UPDATE
         ON DUPLICATE KEY UPDATE said_at = IF(can = VALUES(can), said_at, CURRENT_TIMESTAMP(6)), can = VALUES(can)`,
        [userId, poll.id, new Date(now), new Date(now - CHOOSING)]);
    const [mine] = await db.execute('SELECT place, can FROM event_date_votes WHERE poll_id = ? AND discord_user_id = ? ORDER BY place', [poll.id, userId]);
    const can = mine.filter((v) => Number(v.can)).map((v) => Number(v.place));
    if (!saved && (!mine.length || dates.some((_, i) => wanted.has(i) !== can.includes(i)))) {
        const then = await openPoll(guild.id, id, db);
        return { error: !then || then.stopped_at || ms(then.closes_at) <= now ? CLOSED : BUSY };
    }
    return { dates: can.map((i) => dates[i]) };   // when they pressed twice at once: what is saved
}

/** One person at a time chooses or cancels, and nobody votes meanwhile. `chosen`: the place of the date. */
const claimChoice = async (id, chosen, { db, now }) => (await db.execute(
    'UPDATE event_date_polls SET choosing_at = ?, chosen = COALESCE(?, chosen) WHERE id = ? AND closed_at IS NULL AND (choosing_at IS NULL OR choosing_at <= ?)',
    [new Date(now), chosen, id, new Date(now - CHOOSING)]))[0].affectedRows > 0;
/** Nothing came of it: `poll` as it was read before, so that an earlier choice whose event is there stays the choice. */
const releaseChoice = (poll, db) => db.execute('UPDATE event_date_polls SET choosing_at = NULL, chosen = ? WHERE id = ? AND closed_at IS NULL', [poll.chosen ?? null, poll.id]);
/** Which date an event was made of: its own start says it, and what was chosen only when the start was changed since. */
const placeOf = (poll, event) => { const place = datesOf(poll).indexOf(ms(event.starts_at)); return place >= 0 ? place : poll.chosen; };

/**
 * Make the event of the date somebody chose, in place of the poll.
 * @param {{ place: number, input?: object }} what  place: which date, counted from 0; input: what the event has besides (seats, reminder ...)
 * @returns {{ row, late?, problem? } | { error }}  row: the event
 */
export async function choosePoll({ guild, userId, id, place, input = {}, db = pool, now = Date.now() }) {
    const poll = await openPoll(guild.id, id, db);
    if (!poll) return { error: OVER };
    const at = datesOf(poll)[place];
    if (!at) return { error: 'Choose one of the dates of the poll.' };
    if (at <= now) return { error: 'That date is in the past. Choose another one.' };
    const before = await eventFrom(poll.id, db);
    if (before?.message_id) return { error: 'A date has been chosen already.' };
    if (!await claimChoice(poll.id, place, { db, now })) return { error: 'Somebody is choosing a date for this poll right now.' };
    let made;
    try {
        if (before) await discardUnposted(poll.id, { db, now });   // of an earlier choice that never got through
        made = await createEvent({
            guild, userId, db, now, from: { pollId: poll.id, place, hostId: poll.host_id },
            // The role is not pinged a second time unless somebody asks for it: those who can come are mentioned under the card.
            input: { title: poll.title, note: poll.note, channel_id: poll.channel_id, timezone: poll.timezone, ...input, start: stamp(at) },
        });
    } finally {
        if (!made?.row) await releaseChoice(poll, db);
    }
    if (made.error) return made;
    return { ...made, problem: await finish(guild, { ...poll, chosen: place }, made.row, { db, now }) };
}

/** The event is there: close its poll, show the date on the card, and tell those who are in. */
async function finish(guild, poll, event, { db, now }) {
    const [claim] = await db.execute('UPDATE event_date_polls SET closed_at = ?, stopped_at = COALESCE(stopped_at, ?), choosing_at = NULL, problem = NULL WHERE id = ? AND closed_at IS NULL',
        [new Date(now), new Date(now), poll.id]);
    if (!claim.affectedRows) return null;
    await redrawPoll(guild, poll.id, { db, now }).catch((err) => logger.warn(`[EventDates] card of poll ${poll.id} not redrawn: ${err.message}`, { guildId: guild.id, category: 'events' }));
    return tellOnce(guild, poll, event, { db, now });
}

/** Mention those who are in, under the event's card: once, whoever gets to it first. Returns what went wrong, or null. */
async function tellOnce(guild, poll, event, { db, now }) {
    const [claim] = await db.execute('UPDATE event_date_polls SET voters_told_at = ? WHERE id = ? AND voters_told_at IS NULL', [new Date(now), poll.id]);
    if (!claim.affectedRows) return null;
    const voters = tally(poll, await votesOf(poll.id, db))[placeOf(poll, event)]?.who ?? [];
    const problem = await tellVoters(guild, event, voters, { db });
    if (!problem) return null;
    const text = `Those who can come were not told. ${problem}`;
    await db.execute('UPDATE steam_game_nights SET problem = ? WHERE id = ?', [text.slice(0, 255), event.id]);
    return text;
}

/** Cancel a poll. No event comes of it, and one that was chosen but never got through goes too. Returns { row } or { error }. */
export async function cancelPoll({ guild, id, db = pool, now = Date.now() }) {
    const poll = await openPoll(guild.id, id, db);
    if (!poll) return { error: OVER };
    if (!await claimChoice(poll.id, null, { db, now })) return { error: 'Somebody is choosing a date for this poll right now.' };
    let done;
    try {
        await discardUnposted(poll.id, { db, now });
        [done] = await db.execute(
            `UPDATE event_date_polls SET closed_at = ?, cancelled = 1 WHERE id = ? AND closed_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM steam_game_nights n WHERE n.poll_id = event_date_polls.id)`, [new Date(now), poll.id]);
    } finally {
        if (!done?.affectedRows) await releaseChoice(poll, db);
    }
    if (!done.affectedRows) return { error: 'A date was chosen for this poll, and its event is posted. Cancel the event instead.' };
    await redrawPoll(guild, poll.id, { db, now });
    return { row: poll };
}

/** Post the card once more, for one that was deleted in Discord or never got through. */
export async function repostPoll({ guild, userId, id, db = pool, now = Date.now() }) {
    const poll = await openPoll(guild.id, id, db);
    if (!poll) return { error: OVER };
    const refused = await refusePostChange(guild, userId, { was: null, now: asPost(poll) });
    if (refused) return { error: refused };
    const old = poll.message_id;
    const problem = await post(guild, poll, { db, now });
    if (problem) return { error: problem };
    if (old) await (await guildChannel(guild, poll.channel_id))?.messages.delete(old).catch(() => {});
    return { row: poll };
}

/** The polls of a server that wait for votes or for a date, the ones that close first at the top, with { tally, none, voters, best }. */
export async function listPolls(guildId, { db = pool, now = Date.now() } = {}) {
    let rows;
    try {
        [rows] = await db.execute('SELECT * FROM event_date_polls WHERE guild_id = ? AND closed_at IS NULL ORDER BY closes_at, id', [guildId]);
    } catch (err) {
        if (!notMigrated(err)) throw err;
        return [];
    }
    if (!rows.length) return [];
    const [votes] = await db.query('SELECT poll_id, discord_user_id AS id, place, can FROM event_date_votes WHERE poll_id IN (?) ORDER BY said_at, discord_user_id', [rows.map((r) => r.id)]);
    return rows.map((poll) => {
        const own = votes.filter((v) => v.poll_id === poll.id);
        return { ...poll, tally: tally(poll, own), none: noneOf(own), voters: ids(own).length, best: bestOf(poll, own, now).map((d) => d.i) };
    });
}

/** Somebody left the server: they are not counted on any date of a poll that is still open. */
export async function dropVoter(guild, userId, { db = pool, now = Date.now() } = {}) {
    let rows;
    try {
        [rows] = await db.execute('SELECT DISTINCT p.id FROM event_date_votes v JOIN event_date_polls p ON p.id = v.poll_id WHERE v.discord_user_id = ? AND p.guild_id = ? AND p.closed_at IS NULL', [userId, guild.id]);
    } catch (err) {
        if (!notMigrated(err)) throw err;
        return;
    }
    for (const { id } of rows) {
        await db.execute('DELETE FROM event_date_votes WHERE poll_id = ? AND discord_user_id = ?', [id, userId]);
        await redrawPoll(guild, id, { db, now });
    }
}

// ── what is due ─────────────────────────────────────────────────────────────────────────────

/** Voting is over: the menu goes from the card and the host is told the best dates, once. */
async function stop(guild, poll, { db, now }) {
    if (!poll.stopped_at) {
        const deleted = await isDeleted(guild, poll);   // then the page says it, and the card can be posted again there
        const [claim] = await db.execute('UPDATE event_date_polls SET stopped_at = ?, problem = ?, host_told_at = ? WHERE id = ? AND stopped_at IS NULL AND closed_at IS NULL',
            [new Date(now), deleted ? DELETED : poll.problem, deleted ? new Date(now) : null, poll.id]);
        if (!claim.affectedRows || deleted) return;
    }
    const drawn = await redrawPoll(guild, poll.id, { db, now });
    const seen = drawn !== DELETED;
    const hostIsHere = !!await liveMember(guild, poll.host_id).catch(() => true);   // Discord did not say: a mention does no harm
    const message = closingPost(poll, await votesOf(poll.id, db), { hostIsHere, now });
    const [claim] = await db.execute('UPDATE event_date_polls SET host_told_at = ? WHERE id = ? AND host_told_at IS NULL AND closed_at IS NULL', [new Date(now), poll.id]);
    if (!claim.affectedRows) return;
    const unsaid = seen ? await sayUnder(guild, poll, message, WORDS) : null;
    const problem = unsaid ? `Voting is closed, and the host was not told in Discord. ${unsaid}` : !seen ? DELETED : drawn && `Voting is closed, but the card still shows the menu. ${drawn}`;
    if (problem) await db.execute('UPDATE event_date_polls SET problem = ? WHERE id = ?', [problem.slice(0, 255), poll.id]);
}

/** Close a poll of which no event came: every date has passed and nobody chose one, or the event is over and was never posted. */
async function expire(guild, poll, { db, now }) {
    const [claim] = await db.execute('UPDATE event_date_polls SET closed_at = ?, choosing_at = NULL WHERE id = ? AND closed_at IS NULL AND (choosing_at IS NULL OR choosing_at <= ?)', [new Date(now), poll.id, new Date(now - CHOOSING)]);
    if (claim.affectedRows) await redrawPoll(guild, poll.id, { db, now });
}

/** Somebody chose a date and the bot stopped before the poll was closed. */
async function resume(guild, poll, { db, now }) {
    if (ms(poll.choosing_at) > now - CHOOSING) return;   // they are still at it
    const event = await eventFrom(poll.id, db);
    if (!event) return;
    if (event.closed_at) return expire(guild, poll, { db, now });
    if (!event.message_id) return;                        // runEventCards() posts it, or closes it when its time is over
    await seatVoters(event.id, { pollId: poll.id, place: placeOf(poll, event) }, db);
    await redraw(guild, event, { db });                   // its card was posted without them
    await finish(guild, poll, event, { db, now });
}

/** A poll was closed, by the bot or on the dashboard: draw it once more, whatever was being drawn then, and tell whoever was not told. */
async function settle(guild, poll, { db, now }) {
    await redrawPoll(guild, poll.id, { db, now });
    const event = Number(poll.cancelled) ? null : await eventFrom(poll.id, db);
    if (event?.message_id && !event.closed_at && ms(event.starts_at) > now) await tellOnce(guild, poll, event, { db, now });
    await db.execute('UPDATE event_date_polls SET settled_at = ? WHERE id = ?', [new Date(now), poll.id]);
}

/** Close the votes that are due, finish what was interrupted or closed elsewhere, and post the cards that did not get through. */
export async function runDatePolls({ db = pool, botManager = globalThis.botManager, now = Date.now() } = {}) {
    let due;
    try {
        [due] = await db.execute(
            `SELECT p.*, n.id AS event_id FROM event_date_polls p LEFT JOIN steam_game_nights n ON n.poll_id = p.id
              WHERE p.settled_at IS NULL
                AND (p.closed_at IS NOT NULL OR n.id IS NOT NULL OR p.last_at <= ? OR (p.closes_at <= ? AND (p.stopped_at IS NULL OR p.host_told_at IS NULL))
                     OR (p.message_id IS NULL AND (p.tried_at IS NULL OR p.tried_at <= ?)))
              ORDER BY p.closes_at`,
            [new Date(now), new Date(now), new Date(now - TRY_AGAIN)]);
    } catch (err) {
        if (!notMigrated(err)) throw err;
        return;
    }
    for (const { event_id: eventId, ...poll } of due) {
        try {
            const guild = botManager?.getClientForGuild?.(poll.guild_id)?.guilds?.cache?.get(poll.guild_id);
            if (!guild) continue;   // its bot is not connected: the next minute tries again
            if (poll.closed_at) await settle(guild, poll, { db, now });
            else if (eventId) await resume(guild, poll, { db, now });
            else if (ms(poll.last_at) <= now) await expire(guild, poll, { db, now });
            else if (!poll.message_id) { if (!poll.tried_at || ms(poll.tried_at) <= now - TRY_AGAIN) await post(guild, poll, { db, now }); }
            else await stop(guild, poll, { db, now });
        } catch (err) {
            logger.warn(`[EventDates] poll ${poll.id}: ${err.message}`, { guildId: poll.guild_id, category: 'events' });
        }
    }
}
