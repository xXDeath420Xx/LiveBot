/**
 * A server's year in one picture (29 December 2026): the facts. An admin makes and posts it on Server insights
 * (dashboard/routes/features/insights.js); utils/recap-card.js draws it. Nothing is ever posted by itself.
 *
 * Where a number comes from decides since when it counts:
 *   messages, busiest day, joins   activity_stats, a row per server and day that is never deleted: the whole year
 *   time in voice                  voice_activity, the finished sessions of the last 365 days
 *   people, channels, names        message_stats, the last 180 days, so the first day moves on every night. guild_channel_daily
 *                                  keeps the channels for 400 days and takes over once it reaches back further
 *   emoji                          emoji_usage, also 180 days
 *   streams                        stream_uptime, each streamer's only from the day this server added them
 * A fact that starts later than the others says so ("since July").
 *
 * A fact is offered only when it is worth showing (WORTH): a quiet server gets a small picture, not one full of zeros, and with
 * fewer than MIN_FACTS none at all. Named are only channels that everybody who sees the post can open, and members who are still here
 * and neither hid from leaderboards nor turned message logging off (/privacy).
 */
import { OverwriteType, PermissionFlagsBits as P } from 'discord.js';
import { mayBeNamedClause } from './privacy-settings.js';
import { themeColor } from './guild-theme.js';
import { fetchImageBytes } from './message-images.js';
import { readableName } from '../utils/channel-name-style.js';
import { renderRecapCard } from '../utils/recap-card.js';

export const MIN_FACTS = 3;
const LIST = 5;
/** From how much on a number is worth showing (grown: members more than at the start; channel, emoji, member: messages or uses of one). */
const WORTH = Object.freeze({ messages: 100, day: 25, joined: 5, people: 5, voiceHours: 10, streams: 5, members: 10, grown: 10, channel: 10, emoji: 5, member: 20 });
/** Until the end of 2026 all emoji of a day were put down to the first one; the days since then were counted again (migration 700). */
const EMOJI_FROM = '2026-09-01';

const DAY_MS = 86_400_000;
const num = (v) => Number(v).toLocaleString('en-US');
const people = (n, one, many) => `${num(n)} ${n === 1 ? one : many}`;
const inWords = (day, options) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { timeZone: 'UTC', ...options });
const latest = (...days) => days.filter(Boolean).sort().at(-1) ?? null;

/** In December and January the whole year, in between this year so far. */
export function recapPeriod(now = Date.now()) {
    const today = new Date(now).toISOString().slice(0, 10), month = Number(today.slice(5, 7));
    const year = Number(today.slice(0, 4)) - (month === 1 ? 1 : 0);
    return { year, soFar: month > 1 && month < 12, from: `${year}-01-01`, to: month === 1 ? `${year}-12-31` : today };
}

/** 'since July' for a day in its first week, else 'since 14 July'; '' in the first week of the period that starts on `from`. */
export function sinceWords(day, from) {
    if (!day || Date.parse(day) - Date.parse(from) < 7 * DAY_MS) return '';
    return `since ${inWords(day, { month: 'long', ...(Number(day.slice(8)) > 7 ? { day: 'numeric' } : {}) })}`;
}

/** Can everybody who sees `audience` (without one: every member) open `channel`? Only then may a post there name it. */
export function openToReaders(channel, audience = null) {
    const { guild } = channel;
    const opens = (c, who) => !!c.permissionsFor(who)?.has(P.ViewChannel);
    if (channel.nsfw) return false;
    if (!audience) return opens(channel, guild.roles.everyone);
    // Somebody let in by name may have none of the roles below, so then only what every member can open counts.
    const byName = [...(audience.permissionOverwrites?.cache.values() ?? [])].some((o) => o.type === OverwriteType.Member && o.allow.has(P.ViewChannel));
    if (byName && !opens(channel, guild.roles.everyone)) return false;
    return [...guild.roles.cache.values()].every((role) => !opens(audience, role) || opens(channel, role));
}

const FIRST_DAYS = `
    SELECT (SELECT DATE_FORMAT(MIN(stat_date), '%Y-%m-%d') FROM activity_stats WHERE guild_id = ?) AS server,
           (SELECT DATE_FORMAT(MIN(stat_date), '%Y-%m-%d') FROM message_stats) AS messages,
           (SELECT DATE_FORMAT(MIN(day), '%Y-%m-%d') FROM guild_channel_daily) AS channels,
           (SELECT DATE_FORMAT(MIN(joined_at), '%Y-%m-%d') FROM voice_activity) AS voice,
           (SELECT DATE_FORMAT(stream_start, '%Y-%m-%d') FROM stream_uptime ORDER BY id LIMIT 1) AS streams`;

/** '『💬』𝓵𝓸𝓾𝓷𝓰𝓮' -> '#💬 lounge': plain letters, and no brackets or lines between them. */
const channelName = (c) => (c.isVoiceBased?.() ? '' : '#')
    + (readableName(c.name).replace(/[^\p{L}\p{N}\p{Extended_Pictographic}\u200d\ufe0f\-_&'.]+/gu, ' ').trim() || c.name);

/** The busiest channels a post in `audience` may name; threads count for the channel they are in. */
function channelRows(guild, rows, audience) {
    const byChannel = new Map();
    for (const { channel_id: id, n } of rows) {
        const found = guild.channels.cache.get(String(id));
        const channel = found?.isThread?.() ? found.parent : found;
        if (channel) byChannel.set(channel, (byChannel.get(channel) ?? 0) + Number(n));
    }
    return [...byChannel].filter(([c, n]) => n >= WORTH.channel && openToReaders(c, audience)).sort((a, b) => b[1] - a[1]).slice(0, LIST)
        .map(([c, n]) => ({ text: channelName(c), n }));
}

/** The names of the most active members who are still here. Discord does not answer: no names. */
async function nameRows(guild, rows) {
    if (rows.length < MIN_FACTS) return [];
    const members = await guild.members.fetch({ user: rows.map((r) => String(r.user_id)) }).catch(() => null);
    return rows.map((r) => members?.get(String(r.user_id))).filter((m) => m && !m.user.bot).slice(0, LIST).map((m) => ({ text: m.displayName }));
}

/**
 * @param {{ query: Function }} db
 * @param {import('discord.js').Guild} guild
 * @param {{ now?: number, audience?: import('discord.js').GuildChannel|null }} [opts] audience: the channel it will be posted in
 * @returns {Promise<{ year: number, title: string, enough: boolean, facts: { key: string, label: string, text: string, tile?: object, list?: object }[] }>}
 */
export async function loadYearRecap(db, guild, { now = Date.now(), audience = null } = {}) {
    const g = String(guild.id), { year, soFar, from, to } = recapPeriod(now);
    const rows = async (sql, params) => (await db.query(sql, params))[0];
    const [first] = await rows(FIRST_DAYS, [g]);
    const start = latest(from, first.server);
    const since = (day) => sinceWords(latest(start, day), start);

    const days = await rows(
        `SELECT DATE_FORMAT(stat_date, '%Y-%m-%d') AS day, COALESCE(messages_sent, 0) AS messages, COALESCE(members_joined, 0) AS joined
           FROM activity_stats WHERE guild_id = ? AND stat_date BETWEEN ? AND ?`, [g, from, to]);
    const [writers] = await rows('SELECT COUNT(DISTINCT user_id) AS n FROM message_stats WHERE guild_id = ? AND stat_date BETWEEN ? AND ?', [g, from, to]);
    const channelsFrom = first.channels && first.channels < (first.messages ?? to) ? 'channels' : 'messages';
    const channels = channelRows(guild, await rows(channelsFrom === 'channels'
        ? 'SELECT channel_id, SUM(messages) AS n FROM guild_channel_daily WHERE guild_id = ? AND day BETWEEN ? AND ? GROUP BY channel_id'
        : 'SELECT channel_id, SUM(message_count) AS n FROM message_stats WHERE guild_id = ? AND stat_date BETWEEN ? AND ? GROUP BY channel_id', [g, from, to]), audience);
    const emoji = (await rows(
        `SELECT emoji_id AS id, MAX(emoji_name) AS name, MAX(is_custom) AS custom, SUM(usage_count) AS n FROM emoji_usage
          WHERE guild_id = ? AND stat_date BETWEEN ? AND ? GROUP BY emoji_id HAVING n >= ? ORDER BY n DESC LIMIT ${LIST}`,
        [g, latest(from, EMOJI_FROM), to, WORTH.emoji]))
        .map((e) => ({ n: Number(e.n), text: Number(e.custom) ? `:${e.name}:` : e.id, ...(Number(e.custom) ? { emojiId: String(e.id) } : { emoji: e.id }) }));
    const names = await nameRows(guild, await rows(
        `SELECT user_id, SUM(message_count) AS n FROM message_stats WHERE guild_id = ? AND stat_date BETWEEN ? AND ? AND ${mayBeNamedClause()}
          GROUP BY user_id HAVING n >= ? ORDER BY n DESC LIMIT 15`, [g, from, to, WORTH.member]));
    const [voice] = await rows(
        `SELECT COALESCE(SUM(duration), 0) AS seconds, COUNT(DISTINCT user_id) AS n FROM voice_activity
          WHERE guild_id = ? AND joined_at >= ? AND joined_at < ? + INTERVAL 1 DAY`, [g, from, to]);
    // One stream a day per person: a stream that was cut off, or runs on two sites, is not two.
    const [streams] = await rows(
        `SELECT COUNT(DISTINCT person, day) AS n, COUNT(DISTINCT person) AS streamers FROM (
             SELECT COALESCE(NULLIF(st.discord_user_id, ''), LOWER(st.username)) AS person, DATE(u.stream_start) AS day
               FROM subscriptions sub JOIN streamers st ON st.streamer_id = sub.streamer_id JOIN stream_uptime u ON u.streamer_id = sub.streamer_id
              WHERE sub.guild_id = ? AND sub.departed_at IS NULL AND u.stream_start >= ? AND u.stream_start < ? + INTERVAL 1 DAY
                AND (sub.created_at IS NULL OR u.stream_start >= sub.created_at)) x`, [g, from, to]);
    const [then] = await rows(
        `SELECT DATE_FORMAT(snapshot_date, '%Y-%m-%d') AS day, member_count AS n FROM server_stats_snapshots
          WHERE guild_id = ? AND snapshot_date BETWEEN ? AND ? AND member_count > 0 ORDER BY snapshot_date LIMIT 1`, [g, from, to]);

    const facts = [];
    const tile = (key, label, value, caption, sub, text) => facts.push({ key, label, text, tile: { value, label: caption, sub } });
    const list = (key, label, listed, day) => facts.push({
        key, label, text: `${label.toLowerCase()}${since(day) ? ` ${since(day)}` : ''}: ${listed.map((r) => r.text).join(', ')}`,
        list: { title: label, since: since(day), rows: listed },
    });
    const both = (...parts) => parts.filter(Boolean).join(', ');

    const messages = days.reduce((sum, d) => sum + Number(d.messages), 0);
    const best = days.reduce((a, d) => (Number(d.messages) > Number(a?.messages ?? 0) ? d : a), null);
    if (messages >= WORTH.messages) {
        tile('messages', 'Messages', num(messages), 'messages', '', people(messages, 'message', 'messages'));
        if (Number(best.messages) >= WORTH.day) {
            tile('day', 'Busiest day', inWords(best.day, { day: 'numeric', month: 'long' }), 'busiest day', `${num(best.messages)} messages`,
                `busiest day ${inWords(best.day, { weekday: 'long', day: 'numeric', month: 'long' })} with ${num(best.messages)} messages`);
        }
    }
    const joined = days.reduce((sum, d) => sum + Number(d.joined), 0);
    if (joined >= WORTH.joined) tile('joined', 'New members', num(joined), 'joined', '', `${num(joined)} joined`);
    if (Number(writers.n) >= WORTH.people) {
        tile('people', 'People who wrote', num(writers.n), 'people wrote', since(first.messages), `${num(writers.n)} people wrote${since(first.messages) ? ` ${since(first.messages)}` : ''}`);
    }
    const hours = Math.round(Number(voice.seconds) / 3600);
    if (hours >= WORTH.voiceHours) {
        tile('voice', 'Time in voice', num(hours), 'hours in voice', both(`${people(Number(voice.n), 'person', 'people')}`, since(first.voice)),
            `${num(hours)} hours in voice by ${people(Number(voice.n), 'person', 'people')}${since(first.voice) ? ` ${since(first.voice)}` : ''}`);
    }
    if (Number(streams.n) >= WORTH.streams) {
        const by = people(Number(streams.streamers), 'streamer', 'streamers');
        tile('streams', 'Streams you announce', num(streams.n), 'streams', both(by, since(first.streams)), `${num(streams.n)} streams by ${by}${since(first.streams) ? ` ${since(first.streams)}` : ''}`);
    }
    if (guild.memberCount >= WORTH.members) {
        const more = then ? guild.memberCount - Number(then.n) : 0;
        const grown = more >= WORTH.grown ? `${num(more)} more than ${sinceWords(then.day, from) ? `on ${inWords(then.day, { day: 'numeric', month: 'long' })}` : 'in January'}` : '';
        tile('members', 'Members today', num(guild.memberCount), 'members', grown, both(`${num(guild.memberCount)} members`, grown));
    }
    if (channels.length >= 2) list('channels', 'Busiest channels', channels, first[channelsFrom]);
    if (emoji.length >= MIN_FACTS) list('emoji', 'Most used emoji', emoji, EMOJI_FROM);
    if (names.length >= MIN_FACTS) list('names', 'Most active members', names, first.messages);

    return {
        year, enough: facts.length >= MIN_FACTS, facts,
        title: both(soFar ? 'Our year so far' : 'Our year in numbers', sinceWords(start, from)),
    };
}

/** The recap without the facts in `leave`. */
export const without = (recap, leave = []) => ({ ...recap, facts: recap.facts.filter((f) => !leave.includes(f.key)) });

/** What the picture says, for people who cannot see it (Discord takes 1,024 characters). */
export function inText(guild, recap) {
    const text = `${guild.name}, ${recap.year}. ${recap.title}: ${recap.facts.map((f) => f.text).join('; ')}.`;
    return text.length > 1024 ? `${text.slice(0, 1023)}…` : text;
}

/** The picture as PNG. The server's icon and its own emoji come from Discord; one that cannot be loaded is left out. */
export async function recapPicture(guild, recap, { load = fetchImageBytes } = {}) {
    const get = (url) => (url ? load(url, { maxBytes: 4 * 1024 * 1024, timeoutMs: 5000 }).catch(() => null) : null);
    const [icon, ...facts] = await Promise.all([
        get(guild.iconURL?.({ extension: 'png', size: 256, forceStatic: true })),
        ...recap.facts.map(async (f) => (f.list ? { ...f, list: { ...f.list, rows: await Promise.all(f.list.rows.map(async (r) => (
            r.emojiId ? { ...r, picture: await get(`https://cdn.discordapp.com/emojis/${r.emojiId}.png?size=96`) } : r))) } } : f)),
    ]);
    return renderRecapCard({
        name: readableName(guild.name) || guild.name, year: recap.year, title: recap.title, icon, accent: themeColor(guild.id),
        tiles: facts.filter((f) => f.tile).map((f) => f.tile), lists: facts.filter((f) => f.list).map((f) => f.list),
    });
}
