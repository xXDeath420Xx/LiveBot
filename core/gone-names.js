/*
 * The names of channels, threads and roles that were deleted a moment ago (29 December 2026).
 *
 * A log card is written a moment after what it tells of, and the channel can be gone by then: a temporary voice channel goes with the
 * last one who leaves it. discord.js forgets a deleted channel at once, and a mention of it reads "# unknown". So the delete events
 * leave the name here before they do anything else, and whoever writes a name asks here when nothing better is there.
 *
 *   rememberGone(thing)   a channel, thread or role that was deleted (events/channelDelete.js, threadDelete.js, guildRoleDelete.js)
 *   goneName(id)          its name for ten minutes, or null
 *
 * In memory: the process that gets a server's events also writes its cards.
 */
import { isHiddenChannel } from './hidden-channels.js';

const KEEP_MS = 10 * 60_000;
const MOST = 5000;
const names = new Map();   // id -> { name, at }, the oldest first

export function rememberGone(thing) {
    if (!thing?.id || !thing.name || isHiddenChannel(thing)) return;
    const now = Date.now();
    names.delete(thing.id);
    names.set(thing.id, { name: String(thing.name), at: now });
    for (const [id, gone] of names) {
        if (names.size <= MOST && now - gone.at < KEEP_MS) break;
        names.delete(id);
    }
}

export function goneName(id) {
    const gone = names.get(String(id ?? ''));
    return gone && Date.now() - gone.at < KEEP_MS ? gone.name : null;
}
