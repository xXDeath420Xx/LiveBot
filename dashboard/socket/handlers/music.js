/**
 * The web player's pages (/player/:guildId) join a room per server and are told there that the music changed; each page then
 * asks for it with its own rights (dashboard/routes/music-player.js). The message carries nothing about the music.
 */
import { onMusicChanged } from '../../../core/music-live.js';

const guildOf = (guildId) => globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId) || null;

export async function socketIsMember(user, guildId, { resolveGuild = guildOf } = {}) {
    if (!user?.id || user.kind === 'guest' || !/^\d{17,20}$/.test(String(guildId || ''))) return false;
    return !!(await resolveGuild(String(guildId))?.members.fetch(String(user.id)).catch(() => null));
}

export function musicHandler(io, socket, options) {
    const asked = new Set();   // a page joins once per connection; Discord is not asked again for the same server
    socket.on('music:join', async (guildId) => {
        if (asked.has(guildId) || asked.size > 20) return;
        asked.add(guildId);
        if (await socketIsMember(socket.user, guildId, options)) socket.join(`music:${guildId}`);
    });
}

/** Once per server process, from dashboard/socket/index.js. */
export function tellMusicPages(io) {
    return onMusicChanged((guildId) => io.to(`music:${guildId}`).emit('music:changed'));
}
