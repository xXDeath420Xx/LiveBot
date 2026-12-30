/**
 * User mentions the reader's Discord app cannot name, rewritten as names.
 *
 * Discord draws `<@id>` from two places: the message's `mentions` list, and the users the
 * reader's app already has loaded. A mention inside an embed is never on the list, and neither
 * is one whose ping was suppressed (`allowedMentions: { parse: [] }`): the list only holds the
 * people the message pinged. So a log embed's "<@id> updated their profile", read on a phone
 * that has not loaded that member (most members of a big server, and anyone who left), shows as
 * "@unknown-user".
 *
 * Here each such mention becomes the person's name, linked to their profile:
 * `[Name](https://discord.com/users/id)`. Discord opens that link as the profile card in-app, so
 * the line reads correctly on every device and is still one tap from the person. Names come
 * from core/user-display.js (member cache, then user cache) and, for ids neither cache knows
 * (someone who left before a restart), core/user-lookup.js, which is cached and rate-capped.
 * An id nobody can name stays a mention, exactly as before.
 *
 * Role (`<@&id>`) and channel (`<#id>`) mentions draw as long as there is such a role or channel, because
 * every reader's app has the server's own. A log is read later: with `{ places: true }` (core/log-manager.js)
 * a channel is written as `[#general](link)`, which still says its name when the channel is gone, and what is
 * gone already by its last name (core/gone-names.js).
 */
import { escapeMarkdown } from 'discord.js';
import { userBits } from './user-display.js';
import userLookup from './user-lookup.js';
import { goneName } from './gone-names.js';
import { isHiddenChannel } from './hidden-channels.js';
import logger from '../utils/logger.js';

const USER_MENTION = /<@!?(\d{17,20})>/g;
const CHANNEL_MENTION = /<#(\d{17,20})>/g;
const ROLE_MENTION = /<@&(\d{17,20})>/g;
const CATEGORY = 4;

/** Discord's limits for the two embed texts that draw mentions. */
export const DESCRIPTION_MAX = 4096;
export const FIELD_VALUE_MAX = 1024;

/** How long one post may wait for Discord to name someone neither cache knows. */
export const LOOKUP_WAIT_MS = 1500;

/** Longest name put into a link; Discord's own display names stop at 32. */
const NAME_MAX = 64;

export function profileUrl(id) {
    return `https://discord.com/users/${id}`;
}

/** A name made safe for a markdown link's text: no formatting, no brackets that end the link early. */
export function linkText(name) {
    return escapeMarkdown(String(name).slice(0, NAME_MAX)).replace(/[[\]]/g, '\\$&');
}

/** `[Name](https://discord.com/users/id)` */
export function userLink(id, name) {
    return `[${linkText(name)}](${profileUrl(id)})`;
}

/** The user ids mentioned in any of the texts, de-duplicated. */
export function mentionedUserIds(...texts) {
    const ids = new Set();
    for (const text of texts) {
        if (typeof text !== 'string' || !text.includes('<@')) continue;
        for (const m of text.matchAll(USER_MENTION)) ids.add(m[1]);
    }
    return ids;
}

/**
 * Replace each user mention that has a name in `names` with a profile link. If the links push
 * the text past `max`, the names go in bold without links; if even that is too long, the text
 * is returned unchanged. Never throws.
 *
 * @param {string} text
 * @param {Object<string,string>} names id -> name
 * @param {number} [max]
 */
export function nameUserMentions(text, names, max = Infinity) {
    if (typeof text !== 'string' || !text.includes('<@') || !names) return text;
    const named = (id) => (typeof names[id] === 'string' && names[id].trim() ? names[id].trim() : null);
    const linked = text.replace(USER_MENTION, (m, id) => (named(id) ? userLink(id, named(id)) : m));
    if (linked.length <= max) return linked;
    const bold = text.replace(USER_MENTION, (m, id) => (named(id) ? `**${linkText(named(id))}**` : m));
    return bold.length <= max ? bold : text;
}

/**
 * Channel mentions as names that stay, for texts that are read later: `[#general](link)` while there is such a channel, its last name when
 * it is gone. The mention stays where nobody here knows a name (a channel the bot cannot see). A role is written by name only when it
 * is gone. Too long for `max`: names without links, else the text as it was. Never throws.
 */
export function namePlaceMentions(text, guild, max = Infinity) {
    if (typeof text !== 'string' || !/<(?:#|@&)\d/.test(text)) return text;
    const write = (links) => text.replace(CHANNEL_MENTION, (mention, id) => {
        const channel = guild?.channels?.cache?.get?.(id);
        const name = channel ? !isHiddenChannel(channel) && channel.name : goneName(id);
        if (!name) return mention;
        const tag = `${channel?.type === CATEGORY ? '' : '#'}${linkText(name)}`;
        return channel && links ? `[${tag}](https://discord.com/channels/${guild.id}/${id})` : `**${tag}**`;
    }).replace(ROLE_MENTION, (mention, id) => {
        const name = guild?.roles?.cache?.has?.(id) ? null : goneName(id);
        return name ? `**@${linkText(name)}**` : mention;
    });
    const linked = write(true);
    if (linked.length <= max) return linked;
    const short = write(false);
    return short.length <= max ? short : text;
}

/**
 * id -> name for the ids, from the guild's caches first and then (bounded by `waitMs`) Discord.
 * Ids nobody could name are left out. Never throws.
 *
 * @param {object} guild a discord.js Guild (or anything with members.cache / client.users.cache / client)
 * @param {Iterable<string>} ids
 * @param {object} [o]
 * @param {object} [o.lookup] something with `request(client, ids, { waitMs })` (core/user-lookup.js)
 * @param {number} [o.waitMs]
 */
export async function mentionNames(guild, ids, { lookup = userLookup, waitMs = LOOKUP_WAIT_MS } = {}) {
    const names = {};
    const missing = [];
    for (const id of ids || []) {
        const bits = userBits(guild, id);
        const name = bits.displayName || bits.username;
        if (name) names[id] = name;
        else missing.push(id);
    }
    if (missing.length && guild?.client && typeof lookup?.request === 'function') {
        try {
            const { found = {} } = await lookup.request(guild.client, missing, { waitMs });
            for (const [id, bits] of Object.entries(found)) {
                const name = bits?.displayName || bits?.username;
                if (name) names[id] = name;
            }
        } catch (error) {
            logger.debug(`[EmbedUserNames] lookup failed: ${error.message}`);
        }
    }
    return names;
}

/**
 * Rewrite the user mentions in an embed's description and field values as names (see the file
 * comment). Works on an EmbedBuilder (its `.data`) or a plain embed object, in place, and
 * returns it. Titles, authors and footers do not draw mentions, so they are left alone.
 * Never throws: on any failure the embed goes out as it was.
 *
 * @param {import('discord.js').EmbedBuilder|object} embed
 * @param {object} guild
 * @param {object} [opts] passed to mentionNames; `places: true` also names channels, and roles that are gone (namePlaceMentions)
 */
export async function nameEmbedMentions(embed, guild, { places = false, ...opts } = {}) {
    try {
        const data = embed?.data ?? embed;
        if (!data || typeof data !== 'object') return embed;
        const fields = Array.isArray(data.fields) ? data.fields : [];
        const rewrite = (write) => {
            if (typeof data.description === 'string') data.description = write(data.description, DESCRIPTION_MAX);
            for (const field of fields) if (field && typeof field.value === 'string') field.value = write(field.value, FIELD_VALUE_MAX);
        };
        if (places) rewrite((text, max) => namePlaceMentions(text, guild, max));   // before the wait below, while the names are there
        const ids = mentionedUserIds(data.description, ...fields.map((f) => f?.value));
        if (!ids.size) return embed;
        const names = await mentionNames(guild, ids, opts);
        if (!Object.keys(names).length) return embed;
        rewrite((text, max) => nameUserMentions(text, names, max));
    } catch (error) {
        logger.debug(`[EmbedUserNames] embed left as it was: ${error.message}`);
    }
    return embed;
}

/**
 * The same for plain message text sent with pings suppressed (a DM, an announcement with
 * `allowedMentions: { parse: [] }`). Returns the new text. Never throws.
 *
 * @param {string} text
 * @param {object} guild
 * @param {object} [opts] passed to mentionNames, plus `max` (default 2000, Discord's message limit)
 */
export async function nameTextMentions(text, guild, { max = 2000, ...opts } = {}) {
    try {
        const ids = mentionedUserIds(text);
        if (!ids.size) return text;
        return nameUserMentions(text, await mentionNames(guild, ids, opts), max);
    } catch (error) {
        logger.debug(`[EmbedUserNames] text left as it was: ${error.message}`);
        return text;
    }
}

export default { nameEmbedMentions, nameTextMentions, nameUserMentions, namePlaceMentions, mentionNames, mentionedUserIds, userLink, linkText, profileUrl };
