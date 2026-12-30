/*
 * "The music changed": tells the web player's pages of a server (dashboard/routes/music-player.js) to ask again, whichever
 * process the change happened in. Nothing is sent while nobody has that page open: the pages' own requests say that
 * somebody has (noteWatching). Tested in tests/music-live.test.js.
 */
import { registerInvalidator, publishInvalidate } from './cache-bus.js';

const NAME = 'core/music-live.js#changed';
/** A page asks again at least this often while it is on screen (dashboard/public/js/music-player.js), so this outlasts it. */
export const WATCH_MS = 3 * 60_000;
/** One change often comes as several events: a song that ends, the next one that starts, a queue that moves up. */
export const SETTLE_MS = 200;

const watched = new Map();     // guild id -> until when a page may be open there
const pending = new Map();     // guild id -> timer
const listeners = new Set();

export function noteWatching(guildId, now = Date.now()) {
    watched.set(String(guildId), now + WATCH_MS);
    if (watched.size > 500) for (const [id, until] of watched) if (until <= now) watched.delete(id);
}
export const isWatched = (guildId, now = Date.now()) => (watched.get(String(guildId)) ?? 0) > now;

/** fn(guildId) runs in this process for every change. @returns {() => void} stop listening */
export function onMusicChanged(fn) { listeners.add(fn); return () => listeners.delete(fn); }

function tell(guildId) { for (const fn of listeners) try { fn(String(guildId)); } catch { /* one page must not stop the others */ } }
registerInvalidator(NAME, tell);

export function musicChanged(guildId) {
    const id = String(guildId ?? '');
    if (!id || pending.has(id) || !isWatched(id)) return;
    const timer = setTimeout(() => { pending.delete(id); tell(id); publishInvalidate(NAME, [id]); }, SETTLE_MS);
    timer.unref?.();
    pending.set(id, timer);
}

const EVENTS = ['playerStart', 'playerPause', 'playerResume', 'playerSkip', 'playerError', 'audioTrackAdd', 'audioTracksAdd',
    'audioTrackRemove', 'audioTracksRemove', 'volumeChange', 'emptyQueue', 'queueDelete', 'connection'];
/** Once per player, from index.js. What discord-player has no event for (loop, shuffle, clear) calls musicChanged itself. */
export function attachMusicLive(player) {
    for (const event of EVENTS) player.events.on(event, (queue) => musicChanged(queue?.guild?.id));
}
