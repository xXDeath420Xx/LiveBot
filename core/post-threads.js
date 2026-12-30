/**
 * A thread under each post (Channel post rules page; channel_post_rules.thread_enabled, thread_name, thread_problem, migration 661).
 *
 * events/messageCreate.js hands over a post once typed commands and the channel's own rules are through with it, and core/proxy/proxy.js
 * the post it made for a proxy member. The thread is opened WAIT_MS later: by then the other rules (word and link filters, picture scans,
 * AutoMod) have had their turn, and a post one of them removed gets no thread. When a post goes later, its thread goes too, as long as
 * nobody has written in it (postsGone).
 *
 * Discord's limits: only text and announcement channels, one thread for a message, names of 1 to 100 characters, and a highest number of
 * open threads in a server. When that number or a missing permission is in the way, the page says so (thread_problem).
 */
import { ChannelType, MessageType, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import configCache from '../utils/configCache.js';
import { displayNameFor } from '../utils/display-name.js';
import { formatTimeInZone, getGuildTimezone } from '../utils/guild-timezone.js';
import { postRuleFor } from './channel-post-rules.js';

export const WAIT_MS = 5000;
export const NAME_MAX = 100;
const TOO_OLD_MS = 10 * 60 * 1000;   // a post that waited this long in a busy channel's queue is left alone
const FULL_MS = 10 * 60 * 1000;      // how long to leave a server alone that has no room for threads
/** Channels whose messages can have a thread of their own. */
export const THREAD_CHANNELS = Object.freeze([ChannelType.GuildText, ChannelType.GuildAnnouncement]);
export const NO_PERMISSION = 'The bot may not open threads in this channel. It needs View Channel and Create Public Threads there.';
const FULL = 'This server has as many open threads as Discord allows. New ones are opened again when older ones have closed.';
const PROBLEMS = { 160006: FULL, 160007: FULL, 50001: NO_PERMISSION, 50013: NO_PERMISSION };
const NOTHING_TO_DO = new Set([10003, 10008, 160004, 'MessageExistingThread']);   // channel or message gone, or it has a thread already
const TITLE_BLOCKED = 200001;   // Discord's own AutoMod does not like the name

// ── the name ────────────────────────────────────────────────────────────────────────────────

const cut = (text, max) => (text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…`);

/** The first line of a post that says something, as plain text: no markdown, no server emoji, nothing from behind a spoiler. */
export function postLine(message) {
    const text = String(message.poll?.question?.text || (message.cleanContent ?? message.content) || '')
        .replace(/```[\s\S]*?(?:```|$)/g, ' ')
        .replace(/\|\|[\s\S]+?\|\|/g, '(spoiler)')
        .replace(/<a?:\w+:\d+>|<t:-?\d+(?::\w)?>/g, ' ')
        .replace(/\[([^\]\n]+)\]\(<?https?:\/\/[^\s)]+\)/g, '$1');
    for (const raw of text.split('\n')) {
        const line = raw.replace(/<?https?:\/\/\S+/gi, ' ')
            .replace(/^\s*(?:#{1,3}|-#|>>>|>|[-*•])\s+/, '')
            .replace(/\*\*|__|~~|`/g, '')
            .replace(/(^|[^\w*])([*_])(\S(?:[^*_]*\S)?)\2(?=[^\w*]|$)/g, '$1$3')
            .replace(/\s+/g, ' ').trim();
        if (/[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(line)) return line;
    }
    return /https?:\/\/(?:www\.)?([^\s/<>)]+)/i.exec(text)?.[1] ?? '';   // nothing but a link: its site
}

/** A thread name from the server's pattern. {text} makes room for the rest, and without text the separators around it go too. */
export function threadName(pattern, { user, text = '', date = '' }) {
    const wanted = String(pattern ?? '').replace(/\s+/g, ' ').trim() || '{text}';
    const fill = (t) => wanted.replace(/\{(user|text|date)\}/g, (_, key) => ({ user: cut(user, 60), date, text: t })[key]);
    const name = text
        ? fill(cut(text, Math.max(10, NAME_MAX - fill('').length)))
        : fill('').replace(/^[\s:|,–—•-]+|[\s:|,–—•-]+$/g, '');
    return cut(name.trim() || `Post by ${cut(user, 60)}`, NAME_MAX);
}

// ── opening ─────────────────────────────────────────────────────────────────────────────────

const turns = new Map();       // channel id -> the end of its queue: one thread at a time, so a busy channel waits for Discord in order
const fullUntil = new Map();   // server id -> when to try again after Discord had no room
const gone = new Set();        // the last posts that were deleted

/** Keep the page's note on why threads do not open in step with what just happened. */
async function note(rule, problem) {
    if ((rule.thread_problem ?? null) === problem) return;
    rule.thread_problem = problem;
    await pool.execute('UPDATE channel_post_rules SET thread_problem = ? WHERE guild_id = ? AND channel_id = ?', [problem, rule.guild_id, rule.channel_id]);
    configCache.invalidate('channel_post_rules', `${rule.guild_id}:${rule.channel_id}`);
}

async function open(message, rule) {
    const { guild, channel, id } = message;
    if (gone.has(id) || Date.now() - message.createdTimestamp > TOO_OLD_MS || (fullUntil.get(guild.id) ?? 0) > Date.now()) return;
    const mine = channel.permissionsFor(guild.members.me);
    if (!mine?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.CreatePublicThreads])) { await note(rule, NO_PERMISSION); return; }
    const user = displayNameFor(message.member ?? message.author, guild);
    const date = String(rule.thread_name ?? '').includes('{date}')
        ? formatTimeInZone(new Date(), await getGuildTimezone(guild.id), { day: 'numeric', month: 'short', year: 'numeric' }) : '';
    // Without a duration the library takes the one set for the channel in Discord.
    const start = (name) => message.startThread({ name, reason: 'Channel post rules: a thread under each post' });
    try {
        const thread = await start(threadName(rule.thread_name, { user, date, text: postLine(message) }))
            .catch((err) => { if (err?.code !== TITLE_BLOCKED) throw err; return start(threadName('{text}', { user })); });
        if (gone.has(id)) await thread.delete('Its post was deleted').catch(() => {});   // removed in that very moment
        await note(rule, null);
    } catch (err) {
        if (NOTHING_TO_DO.has(err?.code)) return;
        if (PROBLEMS[err?.code] === FULL) fullUntil.set(guild.id, Date.now() + FULL_MS);
        logger.info(`[PostThreads] no thread in ${channel.id}: ${err.message}`, { guildId: guild.id, category: 'moderation' });
        if (PROBLEMS[err?.code]) await note(rule, PROBLEMS[err.code]);
    }
}

/**
 * A post that stands so far: give it its thread in a moment, when the channel asks for one. Replies and what Discord itself writes get
 * none. Never throws; the promise is done when the rule has been read (the thread comes later, `wait` ms after it).
 */
export async function threadUnderPost(message, { wait = WAIT_MS } = {}) {
    try {
        if (message.type !== MessageType.Default || !THREAD_CHANNELS.includes(message.channel?.type)) return;
        const rule = await postRuleFor(message.guild.id, message.channel.id);
        if (!Number(rule?.thread_enabled)) return;
        const key = message.channel.id;
        setTimeout(() => {
            const turn = (turns.get(key) ?? Promise.resolve()).then(() => open(message, rule))
                .catch((err) => logger.warn(`[PostThreads] ${err.message}`, { guildId: message.guild.id, category: 'moderation' }))
                .finally(() => { if (turns.get(key) === turn) turns.delete(key); });
            turns.set(key, turn);
        }, wait).unref?.();
    } catch (err) {
        logger.warn(`[PostThreads] ${err.message}`, { guildId: message.guild?.id, category: 'moderation' });
    }
}

/** Posts were deleted: a thread that was opened for one goes too, unless somebody has written in it. Never throws. */
export async function postsGone(channel, ids) {
    try {
        for (const id of ids) {
            gone.add(id);
            if (gone.size > 1000) gone.delete(gone.values().next().value);
        }
        if (!channel?.guild) return;
        const empty = ids.map((id) => channel.threads?.cache?.get(id))
            .filter((t) => t && t.ownerId === channel.client.user?.id && t.totalMessageSent === 0);
        if (!empty.length || !Number((await postRuleFor(channel.guild.id, channel.id))?.thread_enabled)) return;
        for (const thread of empty) await thread.delete('Its post was deleted').catch(() => {});   // needs Manage Threads; without it the thread closes by itself
    } catch (err) {
        logger.debug(`[PostThreads] ${err.message}`);
    }
}
