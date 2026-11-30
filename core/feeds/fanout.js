/*
 * Go-live fan-out helpers (feed-latency work, 2026-11-21). Pure, so they are unit-tested without Discord.
 *
 * checkStreamerNow (core/stream-manager.js) used to run the targeted check for EVERY bot client one after
 * another (44 of them, three queries each), so the second server of a streamer was posted ~1.5-3 s after the
 * first, and a slow custom bot early in the list delayed everyone after it. Only the clients that own one of the
 * streamer's servers have anything to do, and they own disjoint servers with their own Discord rate limits, so
 * they run in parallel. discord.js still queues each client's REST calls per route bucket.
 */

/**
 * The clients that own at least one of `guildIds`: the mapped custom bot (guild_bot_mapping), else the default bot.
 * Falls back to every client when nothing can be matched (unknown mapping, clients without ids), so a push is
 * never dropped.
 * @param {Array<object>} clients        botManager client objects ({ isDefaultBot, botId })
 * @param {string[]} guildIds
 * @param {Map<string,string>} mapping   guild id -> custom bot id
 */
export function clientsForGuilds(clients, guildIds, mapping) {
    if (!clients.length) return [];
    if (!guildIds.length) return [];
    const byBot = new Map(clients.filter(c => !c.isDefaultBot && c.botId != null).map(c => [String(c.botId), c]));
    const def = clients.find(c => c.isDefaultBot);
    const out = new Set();
    for (const g of guildIds) {
        const botId = mapping.get(String(g));
        const c = botId ? byBot.get(String(botId)) : def;
        if (c) out.add(c);
        else return clients; // a mapped bot we do not have: let every client decide, as before
    }
    return [...out];
}

/**
 * Split one streamer's subscriptions by the bot that owns each server, the same split the scheduler's per-bot
 * passes make in SQL (core/stream-manager.js loadStreamContext): a server in guild_bot_mapping belongs to that
 * custom bot, any other server to the default bot. Used by the go-live push, which reads every server's
 * subscriptions once and then lets each owner post to its own servers.
 *
 * A server whose mapped bot is not among `clients` lands in `unowned`, and nobody posts there. That is what
 * the per-bot passes did too: the default bot's pass excludes every mapped server.
 * @param {Array<object>} clients        botManager client objects ({ isDefaultBot, botId })
 * @param {Array<{guild_id:string}>} subscriptions
 * @param {Map<string,string>} mapping   guild id -> custom bot id
 * @returns {{ byOwner: Map<object, object[]>, unowned: object[] }}
 */
export function subscriptionsByOwner(clients, subscriptions, mapping) {
    const byBot = new Map(clients.filter(c => !c.isDefaultBot && c.botId != null).map(c => [String(c.botId), c]));
    const def = clients.find(c => c.isDefaultBot) || null;
    const byOwner = new Map();
    const unowned = [];
    for (const sub of subscriptions) {
        const botId = mapping.get(String(sub.guild_id));
        const owner = botId ? byBot.get(String(botId)) : def;
        if (!owner) { unowned.push(sub); continue; }
        if (!byOwner.has(owner)) byOwner.set(owner, []);
        byOwner.get(owner).push(sub);
    }
    return { byOwner, unowned };
}

/**
 * Keep only the subscriptions in `guildIds` (a go-live check asked for by core/feeds/announce-now.js, for the servers
 * where a subscription was just created). No list, or an empty one: every subscription, as before.
 * @param {Array<{guild_id:string}>} subscriptions
 * @param {Iterable<string>|null} guildIds
 */
export function onlyGuilds(subscriptions, guildIds) {
    const want = guildIds ? new Set([...guildIds].map(String)) : null;
    if (!want || !want.size) return subscriptions;
    return subscriptions.filter(s => want.has(String(s.guild_id)));
}
