/*
 * Channels the bot cannot see (29 December 2026).
 *
 * Since 16 November 2026 Discord gives a bot only a placeholder for a channel it may not view
 * (docs.discord.com/developers/resources/channel, "Obfuscated channels"). Over the gateway such a channel keeps its
 * real id, type, position and parent; its name is "___hidden___", its only permission is a View Channel deny for
 * @everyone, and everything else is blank. Over HTTP it is left out of the channel list. The flag CHANNEL_OBFUSCATED
 * marks it. When the bot gains or loses sight of a channel, Discord sends a channelUpdate from one to the other.
 *
 * The placeholder stays in guild.channels.cache. That is right for questions its id, type, position and parent answer:
 * does the channel still exist, is the category empty, how many channels are there. Everything else asks here first:
 *
 *   copying, renaming, locking, moving, scanning, finding by name   visibleChannels(guild)
 *   showing a name to somebody                                      channelTag(c), channelName(c), rowName(c), channelList(list)
 *   comparing two versions of a channel                             visibilityChanged(before, after)
 *   offering channels in a list                                     pickable(channels, keep)
 *   reading a copy we stored before we knew (no flags in it)        isPlaceholderCopy(copy)
 *
 * No imports, so anything can use it: the bots, the dashboard, tests.
 */

/** Discord's channel flag for "you only get a placeholder of this one" (gateway only). Not in discord.js yet. */
export const CHANNEL_OBFUSCATED = 1 << 17;

/** The placeholder's name. Only for stored copies, which have no flags: a live channel is told by its flag. */
export const PLACEHOLDER_NAME = '___hidden___';

const CATEGORY = 4;
const VIEW_CHANNEL = 1024n;

/** Is this live channel (discord.js object or gateway payload) only a placeholder? */
export function isHiddenChannel(channel) {
    const flags = Number(channel?.flags?.bitfield ?? channel?.flags ?? 0);
    return (flags & CHANNEL_OBFUSCATED) !== 0;
}

const keep = (cache, test) => (typeof cache.filter === 'function' ? cache.filter(test) : new Map([...cache].filter(([, c]) => test(c))));

/** The channels of a server the bot can see: the same kind of collection as guild.channels.cache. */
export function visibleChannels(guild) {
    return keep(guild.channels.cache, (c) => !isHiddenChannel(c));
}

/** The placeholders of a server. */
export function hiddenChannels(guild) {
    return keep(guild.channels.cache, isHiddenChannel);
}

const privateName = (c) => (Number(c?.type) === CATEGORY ? 'a private category' : 'a private channel');

/** A channel's name for people: "general", or "a private channel". `missing` is the answer for no channel at all. */
export function channelName(channel, missing = null) {
    if (!channel) return missing;
    return isHiddenChannel(channel) ? privateName(channel) : channel.name ?? missing;
}

/** The same with a #: "#general", or "a private channel". */
export function channelTag(channel, missing = null) {
    if (!channel) return missing;
    return isHiddenChannel(channel) ? privateName(channel) : `#${channel.name}`;
}

/** For somebody who chose such a channel for something the bot has to do there. */
export const CANNOT_SEE = 'The bot cannot see that channel. Give it View Channel there first, or choose another one.';

/** The name for a page that puts its own # in front: "general", or "private channel". */
export function rowName(channel) {
    return channelName(channel)?.replace(/^a (?=private (channel|category)$)/, '') ?? null;
}

/** A list for people: "#rules, #staff and 3 private channels". Takes channels, or rows with { name, hidden }. */
export function channelList(channels) {
    const named = channels.filter((c) => !(c.hidden || isHiddenChannel(c))).map((c) => `#${c.name}`);
    const n = channels.length - named.length;
    if (!n) return named.join(', ');
    const rest = n === 1 ? '1 private channel' : `${n} private channels`;
    return named.length ? `${named.join(', ')} and ${rest}` : rest;
}

/**
 * A channelUpdate in which the bot gained or lost sight of the channel, or never saw it. Nothing but id, type, position
 * and parent can be compared then: the "new" name and permissions were there all along.
 */
export function visibilityChanged(before, after) {
    return isHiddenChannel(before) || isHiddenChannel(after);
}

/** The name a hidden channel gets in a list on the dashboard. */
export const HIDDEN_LABEL = 'private channel (hidden from the bot)';

/**
 * The channels to offer in a list: every one the bot can see, in the order given, then the hidden ones named in `ids`,
 * under HIDDEN_LABEL. Pass the ids this server's settings already use, so that saving a page does not drop a choice
 * the bot has lost sight of. The bot can do nothing in the others, so they are left out.
 */
export function pickable(channels, ids = new Set()) {
    const list = [...(channels?.values?.() ?? channels ?? [])];
    const chosen = list.filter((c) => isHiddenChannel(c) && ids.has(String(c.id)))
        .map((c) => Object.create(c, { name: { value: HIDDEN_LABEL, enumerable: true }, hiddenFromBot: { value: true, enumerable: true } }));
    return [...list.filter((c) => !isHiddenChannel(c)), ...chosen];
}

/**
 * Is this channel or category from a stored backup only a placeholder? Copies made from 16 November to 29 December 2026
 * hold it as if it were the channel. Told by the name and the one deny, so a channel somebody really gave that name
 * (with permissions of its own) is still a channel.
 */
export function isPlaceholderCopy(copy) {
    if (copy?.name !== PLACEHOLDER_NAME) return false;
    const list = Array.isArray(copy.permissionOverwrites) ? copy.permissionOverwrites : [];
    if (list.length !== 1) return false;
    try { return BigInt(list[0].deny ?? 0) === VIEW_CHANNEL && BigInt(list[0].allow ?? 0) === 0n; } catch { return false; }
}
