/*
 * What a signed-in person may choose in a server they need not manage (a card game lobby, their own Buy Me a Coffee
 * posts): the server as a bot of ours sees it, the member asked live from Discord rather than from the sign-in
 * snapshot, and the channels they can see and write in themselves (audit 2026-11-22 M3).
 */

/** The server, when one of our bots is in it. Null otherwise. */
export function botGuild(guildId) {
    return globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;
}

/** The member, or null when they are not in the server any more. */
export async function liveMember(guild, userId) {
    return guild.members.fetch(userId).catch(() => null);
}

/** Text channels both the bot and the member can see and post in. */
export function postableChannels(guild, member) {
    const me = guild.members.me;
    return guild.channels.cache.filter(ch => ch.isTextBased()
        && ch.permissionsFor(me)?.has(['ViewChannel', 'SendMessages'])
        && ch.permissionsFor(member)?.has(['ViewChannel', 'SendMessages']));
}

/** Servers from the person's sign-in that a bot of ours is in, by name. */
export function sharedServers(user) {
    return (user?.guilds || []).filter((g) => botGuild(String(g.id)))
        .map((g) => ({ id: String(g.id), name: String(g.name || 'Server').slice(0, 100) }))
        .sort((a, b) => a.name.localeCompare(b.name));
}
