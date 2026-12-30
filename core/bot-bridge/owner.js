/*
 * Which process has a server's bot, and how to ask it to do something. The dashboard runs without a gateway session; what a bot keeps in
 * memory (word games, caches of members) and what has to happen once is done where its session is.
 */

/** The bot key the bridge knows a client by ('default' for the main bot). */
export function keyOf(client) {
    if (!client) return null;
    return client.isDefaultBot ? 'default' : (client.botId || null);
}

/** Run a bridge method (core/bot-bridge/server.js rpcHandlers) in the process that has this server's bot. null: there is no bridge here. */
export async function askOwner(botManager, guildId, method, args = {}) {
    if (typeof botManager?.remoteRpc !== 'function') return null;
    const client = typeof botManager.getClientForGuild === 'function' ? botManager.getClientForGuild(guildId) : null;
    const key = keyOf(client) || botManager.guildBotMapping?.get?.(guildId) || 'default';
    return botManager.remoteRpc(method, [{ ...args, guildId, botId: key === 'default' ? null : key }], key);
}

/** The server as this process holds it, when its bot has its session here (for the methods that run at the owner). */
export function guildHere(botManager, guildId, botId = null) {
    const client = (botId ? botManager.getClient(botId) : null)
        || (typeof botManager.getLocalClientForGuild === 'function' ? botManager.getLocalClientForGuild(guildId) : botManager.getClientForGuild(guildId));
    return client && !client.isRemote ? client.guilds.cache.get(guildId) || null : null;
}
