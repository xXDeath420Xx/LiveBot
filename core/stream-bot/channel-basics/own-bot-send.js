/*
 * The one own-bot routing layer for the stream bot's chat (Wave A). Every Twitch / Kick send through box.io.sendChat (automations,
 * timers, giveaways, replies) tries the streamer's own bot account first (bot-accounts.js send), and the shared CertiFried bot
 * (core/stream-bot/live.js sendChat, unchanged) is the fallback, called at most once. live.js itself never routes to the own bot:
 * nesting the two would try the own bot twice and could post twice.
 *
 *   wrapSendChatWithOwnBot(io, { bots, ingest }) → io (io.sendChat replaced)
 *     bots: createBotAccounts(...) instance, or null (no own bots: the shared bot sends as before)
 *     A message the own bot sent is noted for the echo guard here; the shared path notes its own after its checks (live.js).
 *
 * Tested in tests/stream-bot-own-bot-automations.test.js with the real createIo and the real createBotAccounts on fakes.
 */
export function wrapSendChatWithOwnBot(io, { bots = null, ingest = null } = {}) {
    const shared = io.sendChat.bind(io);
    io.sendChat = async (msg) => {
        if (!bots || !['twitch', 'kick'].includes(msg?.platform)) return shared(msg);
        // msg.typed: the streamer typed it (Studio Web Live page box). Not an echo: no echo record and not noted, so a command they
        // type is handled like on Twitch, where the box posts with the Stream bot grant.
        const typed = msg.typed === true;
        const r = await bots.send({ platform: msg.platform, channelId: String(msg.channelId), text: msg.text, echo: !typed, fallback: (m) => shared({ ...msg, text: m }) });
        if (r.via === 'own' && !(typed && r.self)) ingest?.noteSent(msg.platform, String(msg.channelId), String(msg.text).slice(0, 500));
        return r.via === 'none' ? { ok: false, error: r.error } : r;
    };
    return io;
}

export default { wrapSendChatWithOwnBot };
