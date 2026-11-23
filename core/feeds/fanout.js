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
