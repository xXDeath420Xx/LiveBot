/** A made-up bot that only has `channels.fetch`, in every server it is asked about: each server finds what the bot finds. */
export function inServers(client) {
    client.isReady ??= () => true;
    client.guilds = { cache: { get: (id) => ({ id, channels: client.channels }), has: () => true } };
    return client;
}
