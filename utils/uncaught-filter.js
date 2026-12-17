/**
 * Uncaught exceptions that must not take the bot down (H-871).
 *
 * @discordjs/ws 1.2.3 (WebSocketShard#destroy) drops a gateway socket that is still CONNECTING:
 * it sets `onerror = null` but only closes sockets that are already OPEN. When that orphan's
 * opening handshake later times out, ws emits 'error' with no listener, and Node throws it as an
 * uncaught exception. The shard has already moved on to a new connection, so the orphan is
 * harmless. On 2026-12-16 between 21:47 and 22:05 UTC this alone restarted the main bot once and
 * the cf-bots workers 14 times, while the server's network was dropping packets.
 *
 * Every socket our own code opens has an error listener, so an orphan is the only way this
 * error reaches the process handler.
 */
const WS_LIB = /[\\/]node_modules[\\/]ws[\\/]lib[\\/]websocket\.js/;

export function isOrphanedHandshakeTimeout(error) {
    return error instanceof Error
        && error.message === 'Opening handshake has timed out'
        && WS_LIB.test(String(error.stack || ''));
}
