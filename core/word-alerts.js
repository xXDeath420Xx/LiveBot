/*
 * Word alerts: a member follows words in a server and gets a private message when somebody writes one there (migration 730).
 *
 *   on              only where the server's staff switched it on (feature page 'word-alerts'; off by default)
 *   the list        each member's own, with /words (commands/community/words.js) or on Your tools (/settings/tools). Staff do not see it.
 *   who hears it    members who can read the channel at that moment, never about their own message, not while they are writing in
 *                   that channel themselves, and at most once in five minutes for a word in a channel
 *   how             one private message a minute at most: what comes in between is in the next one, as far as it is still wanted then
 *   left out        messages of people who opted out of message logging, bots, commands, whatever a filter removed, and the
 *                   channels the staff left out
 *   the message     names the word, the writer and the channel and links to the message. Its text is not copied or stored.
 *
 * events/messageCreate.js calls noteWords() after every filter; the bot that serves a server does this for it alone, so what
 * was told when is in this process only. Followed words are cached per server; a change drops the copy in every process.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, escapeMarkdown, PermissionFlagsBits } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import { getConfig, isEnabledValue, normaliseIdList } from './feature-config.js';
import { isMessageLoggingOptedOut } from './privacy-settings.js';
import { canReadChannel } from './staff-rights.js';
import { CANNOT_WRITE, TOOLS_PAGE } from './personal-tools.js';
import { buildIndex, findWords, LIST_MAX, whyNot, wordKey } from './word-alerts-logic.js';

export const FEATURE = 'word-alerts';
const LOG = '[WordAlerts]';
export const QUIET_MS = 5 * 60_000;
export const WAIT_MS = 4_000;            // a filter, a moderator or the writer may still take the message away
const BETWEEN_MS = 60_000;               // between two private messages to the same person
const SHOWN = 10, WAITING = 50;          // messages in one alert, and the most that wait for the next ones
const CLOSED_MS = 60 * 60_000;           // somebody who cannot be written to is tried again after an hour
const KEEP_MS = 10 * 60_000, RETRY_MS = 30_000;

// ── the list ──

const indexes = new Map();   // guild id -> { until, index: Promise }
const forgetInProcess = (guildId) => { indexes.delete(String(guildId)); };
function changed(guildId) { forgetInProcess(guildId); publishInvalidate('core/word-alerts.js#invalidate', [String(guildId)]); }
registerInvalidator('core/word-alerts.js#invalidate', forgetInProcess);

/** Somebody's words, in one server or in all: [{ id, guild_id, word }], alphabetical. */
export async function wordsFollowed(userId, guildId = null) {
    const [rows] = await pool.execute(
        `SELECT id, guild_id, word FROM word_alerts WHERE user_id = ?${guildId ? ' AND guild_id = ?' : ''} ORDER BY word`, guildId ? [userId, guildId] : [userId]);
    return rows;
}

export const isOnIn = async (guildId) => isEnabledValue((await getConfig(FEATURE, guildId)).enabled);

/** Which of these servers have word alerts on. */
export async function serversWithAlerts(guildIds) {
    if (!guildIds.length) return new Set();
    const [rows] = await pool.query(
        `SELECT guild_id FROM guild_feature_config WHERE feature_key = ? AND guild_id IN (?) AND JSON_UNQUOTE(JSON_EXTRACT(config, '$.enabled')) IN ('1', 'true')`, [FEATURE, guildIds]);
    return new Set(rows.map((r) => String(r.guild_id)));
}

const PROBLEMS = {
    off: 'Word alerts are turned off in this server.',
    empty: 'Write a word to follow, such as pizza. Links and mentions cannot be followed.',
    long: 'That is too long: Discord shows at most 100 characters in a list to choose from.',
    already: 'You follow that word here already.',
    full: `Your list for this server is full: it has to fit into one Discord message (${LIST_MAX.toLocaleString('en-US')} characters). Remove a word first.`,
    unreachable: 'I cannot send you a direct message, so an alert would not reach you. Allow direct messages from this server (its name, Privacy settings), then try again. Nothing was saved.',
};
export const problemText = (problem) => PROBLEMS[problem];

/**
 * Follow a word. Alerts come as private messages, so the first one in a server is announced there: whoever cannot be written
 * to hears it now.
 * @param {object} o
 * @param {{ id: string, name: string }} o.guild
 * @param {import('discord.js').User} o.user   from the bot that serves the server
 * @returns {Promise<{ ok: true, word: string } | { ok: false, problem: string }>}
 */
export async function followWord({ guild, user, text }) {
    if (!await isOnIn(guild.id)) return { ok: false, problem: 'off' };
    const word = wordKey(text);
    const list = (await wordsFollowed(user.id, guild.id)).map((r) => r.word);
    const problem = whyNot(word, list);
    if (problem) return { ok: false, problem };
    if (!list.length) {
        try {
            await user.send({ content: `When somebody writes a word you follow in **${plain(guild.name)}**, I tell you here. Change your words with \`/words\` there or on <${TOOLS_PAGE}>.`, allowedMentions: { parse: [] } });
        } catch (err) {
            if (CANNOT_WRITE.has(err?.code)) return { ok: false, problem: 'unreachable' };
            throw err;
        }
    }
    await pool.execute('INSERT IGNORE INTO word_alerts (guild_id, user_id, word) VALUES (?, ?, ?)', [guild.id, user.id, word]);
    changed(guild.id);
    return { ok: true, word };
}

/** Stop following: one or more of somebody's own rows, or everything in a server. Returns the rows that are gone. */
export async function unfollow(userId, { ids = null, guildId = null }) {
    const rows = (await wordsFollowed(userId, guildId)).filter((r) => !ids || ids.includes(Number(r.id)));
    if (!rows.length) return [];
    await pool.query('DELETE FROM word_alerts WHERE user_id = ? AND id IN (?)', [userId, rows.map((r) => r.id)]);
    for (const g of new Set(rows.map((r) => r.guild_id))) changed(g);
    return rows;
}

/** Somebody left the server (events/guildMemberRemove.js), or is found to be gone: their list for it goes. */
export async function forgetMember(guildId, userId) {
    const [r] = await pool.execute('DELETE FROM word_alerts WHERE guild_id = ? AND user_id = ?', [guildId, userId]);
    if (r.affectedRows) changed(guildId);
}

// ── a message ──

const told = new Map();     // `user|channel|word` -> when
const spoke = new Map();    // `user|channel` -> when somebody who follows words last wrote there
const closed = new Map();   // user -> until when they are left alone, because Discord refused a message to them
const wrote = new Map();    // `user|guild` -> when their last alert of that server went out
const waiting = new Map();  // guild id -> user id -> what they are to be told, oldest first
const texts = new Map();    // message id -> { at, text }: everybody who follows a word asks about the same message

const recent = (map, key, now) => now - (map.get(key) ?? -Infinity) < QUIET_MS;
function note(map, key, now) {
    map.delete(key); map.set(key, now);
    // Oldest first: whatever is past the five minutes goes.
    for (const [k, at] of map) { if (now - at < QUIET_MS) break; map.delete(k); }
}

async function indexOf(guildId, now) {
    const hit = indexes.get(guildId);
    if (hit && hit.until > now) return hit.index;
    const entry = { until: now + KEEP_MS };
    entry.index = pool.execute('SELECT id, user_id, word FROM word_alerts WHERE guild_id = ?', [guildId]).then(([rows]) => buildIndex(rows), (err) => {
        entry.until = now + RETRY_MS;   // not a query for every message while the database is away
        logger.warn(`${LOG} Could not read the followed words of a server: ${err.message}`, { guildId });
        return null;
    });
    indexes.set(guildId, entry);
    return entry.index;
}

/** The words followed in a server and the channels its staff left out, as they are now. Null while word alerts are off there. */
async function inForce(guildId, now) {
    const cfg = await getConfig(FEATURE, guildId);
    if (!isEnabledValue(cfg.enabled)) return null;
    const out = normaliseIdList(cfg.ignored_channels);
    return { index: await indexOf(guildId, now), leftOut: (channel) => out.includes(channel.id) || out.includes(channel.parentId) };
}

/**
 * A message that every filter let through. Never throws and is not waited for.
 * @param {object} m
 * @param {string} m.authorId   the account that wrote it
 * @param {string} m.name       the name it was written under (a proxy member's, for a message posted under one)
 */
export function noteWords(m) {
    return look(m).catch((err) => logger.warn(`${LOG} ${err.message}`, { guildId: m?.guild?.id }));
}

async function look({ guild, channel, id, content, authorId, name }) {
    if (!guild || !content) return;
    const now = Date.now(), here = await inForce(guild.id, now), index = here?.index;
    if (!index?.people.size) return;
    if (index.people.has(authorId)) note(spoke, `${authorId}|${channel.id}`, now);
    if (here.leftOut(channel)) return;

    const people = new Map();   // user id -> [{ word, id }]
    for (const word of findWords(index, content)) {
        for (const [userId, rowId] of index.words.get(word)) {
            if (userId === authorId || recent(told, `${userId}|${channel.id}|${word}`, now) || recent(spoke, `${userId}|${channel.id}`, now) || closed.get(userId) > now) continue;
            if (!people.has(userId)) people.set(userId, []);
            people.get(userId).push({ word, id: rowId });
        }
    }
    if (!people.size || await isMessageLoggingOptedOut(authorId)) return;
    await Promise.all([...people].map(([userId, words]) => toTell(guild, userId, { channel, id, name, words, at: now })));
}

const pause = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); });

/** Somebody is to hear about a message. Resolves when they have, or when there was nothing left to tell. */
function toTell(guild, userId, find) {
    const isNew = !waiting.has(guild.id);
    if (isNew) waiting.set(guild.id, new Map());
    const people = waiting.get(guild.id), finds = people.get(userId) ?? [];
    if (finds.length >= WAITING) return null;
    people.set(userId, [...finds, find]);
    const over = new Promise((r) => { find.over = r; });
    if (isNew) void tellAll(guild, people);
    return over;
}

/**
 * Everything a server has to tell, one person after the other. One message a minute for a person, so somebody who follows very many
 * words keeps nobody else waiting, and is not written to all the time.
 */
async function tellAll(guild, people) {
    while (people.size) {
        const now = Date.now();
        let userId = null, due = Infinity;
        for (const [id, finds] of people) {
            const at = Math.max(finds[0].at + WAIT_MS, (wrote.get(`${id}|${guild.id}`) ?? -Infinity) + BETWEEN_MS);
            if (at < due) { due = at; userId = id; }
        }
        if (due > now) { await pause(Math.min(due - now, WAIT_MS)); continue; }   // somebody else may come first by then
        const finds = people.get(userId), ready = finds.filter((f) => f.at + WAIT_MS <= now), done = new Set(ready);
        people.delete(userId);
        try { for (const f of await tell(guild, userId, ready)) done.delete(f); } catch (err) { logger.warn(`${LOG} ${err.message}`, { guildId: guild.id }); }
        const left = [...finds.filter((f) => !done.has(f)), ...people.get(userId) ?? []];
        if (left.length) people.set(userId, left);
        for (const f of done) f.over();
    }
    waiting.delete(guild.id);
}

/** What a message says now: null when it is gone, undefined when Discord does not answer. */
function textOf(channel, id, now) {
    for (const [k, { at }] of texts) { if (now - at < WAIT_MS) break; texts.delete(k); }
    if (!texts.has(id)) {
        texts.set(id, { at: now, text: channel.messages.fetch({ message: id, force: true, cache: false }).then((m) => m?.content, (err) => (err?.code === 10008 ? null : undefined)) });
    }
    return texts.get(id).text;
}

/** Tell somebody what of this is still true and still wanted, in one message. Returns what did not fit into it. */
async function tell(guild, userId, finds) {
    let member;
    try { member = await guild.members.fetch(userId); } catch (err) {
        if (err?.code === 10007) await forgetMember(guild.id, userId);   // not in the server any more
        return [];
    }
    const now = Date.now(), news = [], said = new Set();
    const here = await inForce(guild.id, now);
    if (!here) return [];
    // Their list as it is now; when it cannot be read, as it was when the message came.
    const followed = ({ word, id }) => ({ word, id: here.index ? here.index.words.get(word)?.get(userId) : id });
    const wait = [...finds];
    while (wait.length && news.length < SHOWN) {
        const find = wait.shift(), { channel } = find, key = (word) => `${userId}|${channel.id}|${word}`;
        if (now - find.at > QUIET_MS || recent(spoke, `${userId}|${channel.id}`, now)) continue;   // old news, or they are there themselves
        const wanted = find.words.map(followed).filter(({ id }) => id);
        if (!wanted.length || here.leftOut(channel)) continue;
        if (!await canReadChannel({ id: userId, guild, member, free: false }, channel.id)) continue;
        if (!channel.permissionsFor(member)?.has(PermissionFlagsBits.ReadMessageHistory)) continue;
        const text = await textOf(channel, find.id, now);
        if (text === null) continue;
        const still = text === undefined ? null : findWords(buildIndex(wanted.map(({ word, id }) => ({ word, id, user_id: userId }))), text);
        const words = wanted.filter(({ word }) => (!still || still.includes(word)) && !said.has(key(word)) && !recent(told, key(word), now));
        if (!words.length) continue;
        for (const { word } of words) said.add(key(word));
        news.push({ channelId: channel.id, id: find.id, name: find.name, words });
    }
    if (!news.length || closed.get(userId) > now) return [];
    note(wrote, `${userId}|${guild.id}`, now);
    try {
        await member.send(alertMessage({ guild, news }));
    } catch (err) {
        if (!CANNOT_WRITE.has(err?.code)) throw err;
        closed.set(userId, Date.now() + CLOSED_MS);
        return [];
    }
    for (const key of said) note(told, key, now);
    return wait;
}

const plain = (s) => escapeMarkdown(String(s ?? ''), { maskedLink: true });
export const STOP = 'wordalert:';

const linkTo = (guild, { channelId, id }) => `https://discord.com/channels/${guild.id}/${channelId}/${id}`;

/** "**pizza**, **pasta** and 3 more", in a length that leaves room for the rest of the message */
function named(words) {
    const shown = [];
    for (const { word } of words) { if (shown.join(', ').length > 200) break; shown.push(`**${plain(word)}**`); }
    if (shown.length < words.length) shown.push(`${words.length - shown.length} more`);
    return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0];
}

/**
 * The private message: who wrote which word where, the way there, and how to stop.
 * @param {object} o
 * @param {Array<{ channelId: string, id: string, name: string, words: Array<{ word: string, id: number }> }>} o.news  one per message
 */
export function alertMessage({ guild, news }) {
    const words = news.flatMap((n) => n.words);
    const what = words.length > 1 ? 'these words' : 'this word';
    // The rows this button removes ride in its id, which Discord limits to 100 characters.
    const ids = [...new Set(words.map((w) => w.id))].reduce((all, x) => (`${STOP}${all}-${x}`.length <= 100 ? (all ? `${all}-${x}` : String(x)) : all), '');
    const wroteWhere = (n) => `${plain(n.name).slice(0, 100)} wrote ${named(n.words)} in <#${n.channelId}>`;
    const buttons = [new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel(`Stop following ${what}`).setCustomId(`${STOP}${ids}`)];
    let text;
    if (news.length === 1) {
        text = `${wroteWhere(news[0])}, ${plain(guild.name)}.`;
        buttons.unshift(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open the message').setURL(linkTo(guild, news[0])));
    } else {
        text = `New in ${plain(guild.name)}:`;
        for (const n of news) { const line = `\n- ${wroteWhere(n)}: ${linkTo(guild, n)}`; if (text.length + line.length <= 1700) text += line; }
    }
    return {
        content: `${text}\n-# You follow ${what} there. Stop with the button, with /words in the server, or on <${TOOLS_PAGE}>.`,
        components: [new ActionRowBuilder().addComponents(buttons)],
        allowedMentions: { parse: [] },
    };
}

/** For tests. */
export function _reset() { for (const m of [told, spoke, closed, wrote, waiting, texts, indexes]) m.clear(); }
