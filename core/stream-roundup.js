/*
 * The monthly round-up of the streamers a server follows: how long they were live, which games, the longest stream.
 * Off until somebody switches it on (the `stream-roundup` spec, a part of the Streamers page).
 *
 *   numbers   stream_uptime (core/stream-session-recorder.js): every stream of every followed channel, all platforms
 *   when      on the 1st, at the chosen hour in the server's timezone, for the month that ended (jobs/weekly-recap-
 *             scheduler.js looks once an hour). stream_roundup_posts (migration 716) has one row per server and month,
 *             taken before posting, so a month is posted once
 *   order     by time live, never by viewers: a server can show viewer numbers beside it, which changes no place
 *   left out  whoever is not announced here (paused, off the list, blocked, a role that is never announced), and whoever
 *             asked not to be shown: /privacy opt-out leaderboards, or "Don't track me" on /privacy/viewer
 *   people    who a streamer is comes from this server's own link or their own sign-in (core/streamer-links.js), as on the
 *             Streamers page. Only an opt-out counts by the link of any server: they asked us, not one server
 *
 * The post, what the page shows (core/post-previews/stream-roundup.js) and /socials streamer roundup are the same message (roundupMessage).
 */
import { EmbedBuilder, PermissionFlagsBits, escapeMarkdown } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { channelUrl } from '../utils/channel-url.js';
import { formatTimeInZone, getGuildTimezone, getLocalDateParts } from '../utils/guild-timezone.js';
import { getConfig, isEnabledValue } from './feature-config.js';
import { themeColor } from './guild-theme.js';
import { zonedTimeToUtc } from './scheduled-announcements-manager.js';
import { formatSessionDuration } from './stream-session-logic.js';
import { findBlockedStreamer } from './streamer-blocklist.js';
import { ON_LIST_SQL } from './streamer-departure.js';
import { linkedUserSql } from './streamer-links.js';

export const FEATURE = 'stream-roundup';
const TOP = 10;
const GAMES = 5;
const DESCRIPTION_MAX = 4000;   // Discord takes 4,096
const DAY = 86_400_000;
/** A stream that began before the month still counts for the part inside it. None is longer than this. */
const LOOK_BACK = 7 * DAY;
const NAME_FROM = { twitch: 2, kick: 1 };   // whose name a person with several channels goes by, as on the Streamers page

export function settingsOf(config) {
    const hour = config?.hour === null || config?.hour === undefined || config?.hour === '' ? 12 : Number(config.hour);
    return { on: isEnabledValue(config?.enabled), channelId: config?.channel_id || null, hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 12, viewers: isEnabledValue(config?.show_viewers) };
}

// ── the month ───────────────────────────────────────────────────────────────────────────────

/** The month `back` months before the one `now` is in, in the server's timezone: { key, name, from, to }, times in ms. */
export function monthOf(now, tz, back = 1) {
    const here = getLocalDateParts(new Date(now), tz);
    const start = (n) => zonedTimeToUtc(here.year, here.month + n, 1, 0, 0, tz).getTime();
    const first = new Date(Date.UTC(here.year, here.month - back, 1));
    return {
        key: first.toISOString().slice(0, 7), from: start(-back), to: start(1 - back),
        name: new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(first),
    };
}

/** When the round-up of the month before `now`'s is due, and when the next one goes out. */
export function dueTimes(now, tz, hour) {
    const here = getLocalDateParts(new Date(now), tz);
    const at = (n) => zonedTimeToUtc(here.year, here.month + n, 1, hour, 0, tz).getTime();
    return { due: at(0), next: now < at(0) ? at(0) : at(1) };
}

/**
 * Count one month. rows: { person, platform, username, start, end, game, peak }, times in ms.
 *
 * All channels of a person are one entry. A stream that runs on two platforms at once is one stream, and its time counts
 * once: only what is not covered yet is added. A stream counts for the game it ended with, the one that is recorded.
 */
export function countMonth(rows, { from, to }) {
    const people = new Map();
    const games = new Map();
    let longest = null;
    for (const r of [...rows].sort((a, b) => a.start - b.start || a.end - b.end)) {
        const start = Math.max(r.start, from);
        const end = Math.min(r.end, to);
        if (!(end > start)) continue;
        let p = people.get(r.person);
        if (!p) people.set(r.person, p = { platform: r.platform, username: r.username, ms: 0, streams: 0, peak: null, until: 0, since: 0, game: null });
        if ((NAME_FROM[r.platform] || 0) > (NAME_FROM[p.platform] || 0)) Object.assign(p, { platform: r.platform, username: r.username });
        const isNew = start >= p.until;
        if (isNew) { p.streams++; p.since = start; p.game = null; }
        p.ms += Math.max(0, end - Math.max(start, p.until));
        p.until = Math.max(p.until, end);
        if (r.peak !== null && r.peak !== undefined) p.peak = Math.max(p.peak ?? 0, Number(r.peak));
        if (r.game && !p.game) {
            p.game = r.game;
            const key = r.game.toLowerCase();
            const g = games.get(key) || { name: r.game, streams: 0, people: new Set() };
            g.streams++;
            g.people.add(r.person);
            games.set(key, g);
        }
        if (!longest || p.until - p.since > longest.ms) longest = { person: r.person, ms: p.until - p.since, start: p.since, game: p.game };
    }
    const byName = (a, b) => a.username.localeCompare(b.username);
    return {
        people: [...people.values()].sort((a, b) => b.ms - a.ms || byName(a, b)),
        games: [...games.values()].map((g) => ({ name: g.name, streams: g.streams, people: g.people.size })).sort((a, b) => b.streams - a.streams || b.people - a.people || a.name.localeCompare(b.name)),
        longest: longest && { ...longest, person: people.get(longest.person) },
        streams: [...people.values()].reduce((n, p) => n + p.streams, 0),
        ms: [...people.values()].reduce((n, p) => n + p.ms, 0),
    };
}

// ── the message ─────────────────────────────────────────────────────────────────────────────

const number = (n) => Number(n).toLocaleString('en-US');
const some = (n, what) => `${number(n)} ${what}${n === 1 ? '' : 's'}`;
/** "62 hours"; under an hour the minutes. */
const time = (ms) => (ms >= 3_600_000 ? some(Math.round(ms / 3_600_000), 'hour') : some(Math.max(1, Math.round(ms / 60_000)), 'minute'));
const link = (p) => { const url = channelUrl(p.platform, p.username); const name = escapeMarkdown(p.username); return url ? `[${name}](${url})` : name; };

/** The names that fit, then how many more. */
function names(people, room) {
    const out = [];
    let used = 0;
    for (const p of people) {
        const name = escapeMarkdown(p.username);
        if (used + name.length + 2 > room) break;
        out.push(name);
        used += name.length + 2;
    }
    return out.join(', ') + (out.length < people.length ? ` and ${number(people.length - out.length)} more` : '');
}

export function roundupPayload(guildId, month, counted, { viewers = false, tz = 'UTC', soFar = false } = {}) {
    const { people, games, longest } = counted;
    const top = people.slice(0, TOP).map((p, i) => `${i + 1}. ${link(p)}: ${time(p.ms)} in ${some(p.streams, 'stream')}${viewers && p.peak !== null ? `, up to ${some(p.peak, 'viewer')}` : ''}`);
    const text = [`${some(people.length, 'streamer')}, ${some(counted.streams, 'stream')}, ${time(counted.ms)} live.`, '', '**Most time live**', ...top];
    if (people.length > TOP) text.push('', `Also live: ${names(people.slice(TOP), Math.min(2000, DESCRIPTION_MAX - text.join('\n').length))}`);
    const embed = new EmbedBuilder().setColor(themeColor(guildId, 'primary')).setTitle(`Streams in ${month.name}${soFar ? ' so far' : ''}`).setDescription(text.join('\n'));
    if (games.length) embed.addFields({ name: 'Favourite games', value: games.slice(0, GAMES).map((g) => `${escapeMarkdown(g.name.slice(0, 100))}: ${some(g.streams, 'stream')} by ${some(g.people, 'streamer')}`).join('\n') });
    if (longest) {
        const day = formatTimeInZone(longest.start, tz, { day: 'numeric', month: 'long' });
        embed.addFields({ name: 'Longest stream', value: `${link(longest.person)}: ${formatSessionDuration(longest.ms / 1000)} on ${day}${longest.game ? `, ${escapeMarkdown(longest.game.slice(0, 100))}` : ''}` });
    }
    return { embeds: [embed], allowedMentions: { parse: [] } };
}

// ── who is in it ────────────────────────────────────────────────────────────────────────────

const personOf = (r) => r.discord_user_id || `streamer:${r.streamer_id}`;
const ms = (v) => (v instanceof Date ? v.getTime() : new Date(v).getTime());

/** The people behind these rows who opted out of leaderboards. Another server may know whose channel it is when this one does not. */
async function optedOut(rows) {
    const [settings] = await pool.query('SELECT user_id FROM user_privacy_settings WHERE opt_out_leaderboards = 1');
    if (!settings.length) return [];
    const quiet = new Set(settings.map((s) => String(s.user_id)));
    const [links] = await pool.query('SELECT streamer_id, linked_user_id FROM subscriptions WHERE linked_user_id IS NOT NULL AND streamer_id IN (?)', [[...new Set(rows.map((r) => r.streamer_id))]]);
    const theirs = new Set(links.filter((l) => quiet.has(String(l.linked_user_id))).map((l) => String(l.streamer_id)));
    return rows.filter((r) => quiet.has(r.discord_user_id) || theirs.has(String(r.streamer_id))).map(personOf);
}

/**
 * The rows of everybody who may be shown. One account that is blocked or opted out takes the whole person out. What cannot
 * be read throws, so a round-up never goes out with somebody in it who asked to stay out.
 */
async function shownOnly(guild, rows) {
    const out = new Set(await optedOut(rows));
    for (const r of rows) {
        if (await findBlockedStreamer(guild.id, { platform: r.platform, platformUserId: r.platform_user_id, username: r.username })) out.add(personOf(r));
    }
    const [accounts] = await pool.query("SELECT platform, platform_user_id, login FROM viewer_privacy_optouts WHERE level = 'all'");
    const hidden = new Set(accounts.flatMap((a) => [`${a.platform}:${a.platform_user_id}`, a.login ? `${a.platform}:@${String(a.login).toLowerCase()}` : null]));
    for (const r of rows) if (hidden.has(`${r.platform}:${r.platform_user_id}`) || hidden.has(`${r.platform}:@${r.username.toLowerCase()}`)) out.add(personOf(r));

    const [[server]] = await pool.query('SELECT stream_ignored_roles FROM guilds WHERE guild_id = ?', [guild.id]);
    const never = new Set(JSON.parse(server?.stream_ignored_roles || '[]'));
    const members = [...new Set(rows.map((r) => r.discord_user_id).filter(Boolean))];
    // Asked for by id: a custom bot keeps only some members in memory.
    for (let i = 0; never.size && i < members.length; i += 100) {
        const found = await guild.members.fetch({ user: members.slice(i, i + 100) });
        for (const [id, m] of found) if (m.roles.cache.some((role) => never.has(role.id))) out.add(id);
    }
    return rows.filter((r) => !out.has(personOf(r)));
}

/** The message for one month, or null when none of the followed streamers was live. */
export async function roundupMessage(guild, month, { viewers = false, tz = 'UTC', soFar = false } = {}) {
    const [rows] = await pool.query(
        `SELECT st.streamer_id, st.platform, st.platform_user_id, st.username, ${await linkedUserSql('sub', 'st')} AS discord_user_id, u.stream_start, u.stream_end, u.last_seen_at, u.game, u.peak_viewers
           FROM subscriptions sub
           JOIN streamers st ON st.streamer_id = sub.streamer_id
           JOIN stream_uptime u ON u.streamer_id = sub.streamer_id
          WHERE sub.guild_id = ? AND sub.paused = 0 AND ${ON_LIST_SQL} AND u.stream_start >= ? AND u.stream_start < ?`,
        [guild.id, new Date(month.from - LOOK_BACK), new Date(month.to)]);
    if (!rows.length) return null;
    const counted = countMonth((await shownOnly(guild, rows)).map((r) => ({
        person: personOf(r), platform: r.platform, username: r.username, start: ms(r.stream_start), end: ms(r.stream_end ?? r.last_seen_at ?? r.stream_start), game: r.game, peak: r.peak_viewers,
    })), month);
    return counted.people.length ? roundupPayload(guild.id, month, counted, { viewers, tz, soFar }) : null;
}

/** What to show on request: the last month, or this one so far when the last had no streams. { month, soFar, message } */
export async function latestRoundup(guild, { viewers = null, now = Date.now() } = {}) {
    const show = viewers ?? settingsOf(await getConfig(FEATURE, guild.id)).viewers;
    const tz = await getGuildTimezone(guild.id);
    for (const back of [1, 0]) {
        const month = monthOf(now, tz, back);
        const message = await roundupMessage(guild, month, { viewers: show, tz, soFar: back === 0 });
        if (message) return { month: month.name, soFar: back === 0, message };
    }
    return { month: null, soFar: false, message: null };
}

// ── posting ─────────────────────────────────────────────────────────────────────────────────

const guildOf = (guildId) => globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;

/** The channel to post in, or a sentence why the bot cannot. */
async function channelFor(guild, channelId) {
    const channel = guild.channels.cache.get(channelId) ?? await guild.channels.fetch(channelId).catch(() => null);
    if (!channel?.isTextBased?.()) return { problem: 'The channel does not exist any more. Choose another one.' };
    const can = channel.permissionsFor?.(guild.members.me);
    const missing = ['ViewChannel', 'SendMessages', 'EmbedLinks'].filter((p) => can && !can.has(PermissionFlagsBits[p]));
    if (missing.length) return { problem: `The bot needs ${missing.map((p) => p.replace(/([a-z])([A-Z])/g, '$1 $2')).join(', ')} in #${channel.name}.` };
    return { channel };
}

/** Take a month for a server. False when it was taken before. */
async function take(guildId, key) {
    const [r] = await pool.execute('INSERT IGNORE INTO stream_roundup_posts (guild_id, month) VALUES (?, ?)', [guildId, key]);
    return r.affectedRows > 0;
}

const when = (at, tz) => `${formatTimeInZone(at, tz, { day: 'numeric', month: 'long' })} at ${formatTimeInZone(at, tz, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} (${tz})`;

/**
 * The settings were saved. Just switched on: the first post is the next one due, not one for a month that ended before.
 * Anything else leaves the month alone, so a post that waits for a working channel still goes out.
 * Returns the sentence for the person who saved ('' while it is off).
 */
export async function startRoundup(guildId, { switchedOn = true, now = Date.now() } = {}) {
    const s = settingsOf(await getConfig(FEATURE, guildId));
    if (!s.on) return '';
    if (!s.channelId) return 'Choose a channel: until then nothing is posted.';
    const tz = await getGuildTimezone(guildId);
    const { due, next } = dueTimes(now, tz, s.hour);
    if (switchedOn) await take(guildId, monthOf(now, tz, now >= due ? 1 : 2).key);
    return `Next post: ${when(next, tz)}.`;
}

/** Post the round-up of the month that ended, if its time has come and it was not posted. Says what it did. */
export async function postRoundupIfDue(guildId, { now = Date.now() } = {}) {
    const s = settingsOf(await getConfig(FEATURE, guildId));
    if (!s.on || !s.channelId) return 'off';
    const tz = await getGuildTimezone(guildId);
    if (now < dueTimes(now, tz, s.hour).due) return 'waiting';
    const month = monthOf(now, tz);
    const [[last]] = await pool.execute('SELECT month FROM stream_roundup_posts WHERE guild_id = ? ORDER BY month DESC LIMIT 1', [guildId]);
    if (last && last.month >= month.key) return 'done';
    if (!last) { await take(guildId, month.key); return 'first'; }   // switched on without startRoundup(): wait for the next month

    const guild = guildOf(guildId);
    if (!guild) return 'no bot';
    const { channel, problem } = await channelFor(guild, s.channelId);
    if (problem) return 'no channel';
    const message = await roundupMessage(guild, month, { viewers: s.viewers, tz });
    if (!await take(guildId, month.key)) return 'done';
    if (!message) return 'no streams';
    let sent;
    try {
        sent = await channel.send(message);
    } catch (error) {
        logger.warn(`[StreamRoundup] ${guildId}: ${month.key} not posted, trying again in an hour: ${error.message}`);
        await pool.execute('DELETE FROM stream_roundup_posts WHERE guild_id = ? AND month = ?', [guildId, month.key]);
        return 'not sent';
    }
    await pool.execute('UPDATE stream_roundup_posts SET channel_id = ?, message_id = ? WHERE guild_id = ? AND month = ?', [channel.id, sent.id, guildId, month.key])
        .catch((error) => logger.warn(`[StreamRoundup] ${guildId}: posted ${month.key}, but not noted where: ${error.message}`));
    logger.info(`[StreamRoundup] ${guildId}: posted ${month.key}`);
    return 'posted';
}

/** Once an hour, from jobs/weekly-recap-scheduler.js. */
export async function runRoundupCycle({ now = Date.now() } = {}) {
    const [rows] = await pool.execute('SELECT guild_id FROM guild_feature_config WHERE feature_key = ?', [FEATURE]);
    for (const { guild_id: guildId } of rows) {
        await postRoundupIfDue(String(guildId), { now }).catch((error) => logger.warn(`[StreamRoundup] ${guildId}: ${error.message}`));
    }
}

/** For the page: the server's timezone and the last one posted, as a sentence or null. */
export async function roundupStatus(guildId) {
    const [[last]] = await pool.execute('SELECT month FROM stream_roundup_posts WHERE guild_id = ? AND message_id IS NOT NULL ORDER BY month DESC LIMIT 1', [guildId]);
    return {
        zone: await getGuildTimezone(guildId),
        last: last ? `Last post: ${new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${last.month}-01T00:00:00Z`))}.` : null,
    };
}
