/*
 * Autoplay of the music player (Music page, /music settings autoplay): when the queue runs out, go on with songs like the
 * ones that just played. They come from the radio of the stream bot (core/stream-bot/music/radio.js: Deezer's free public
 * API, each song matched to a Spotify track, so it plays like any other request). With "AI recommendations" Gemini is asked
 * first. When nothing is found, the channel the music was started from is told, instead of silence.
 *
 *   continueQueue({ queue, player, source, requestedBy }) → { added: Track[], reason }     called on emptyQueue (index.js)
 *     Nothing happens after a clip or spoken text: those are no songs to go on from.
 * Only titles and artists of songs leave the bot, never who asked for them. Tested in tests/music-autoplay.test.js.
 */
import logger from '../utils/logger.js';
import { createRadio, nameKey } from './stream-bot/music/radio.js';
import { isClip } from './voice-clips.js';

const WANT = 3, SEEDS = 3, AI_LOOKUPS = 8;

let radio = null;
const live = {
    radio: () => (radio ??= createRadio()),
    recommend: async (seed) => (await import('../utils/gemini-api.js')).generatePlaylistRecommendations(seed.title, seed.artist, null, [], null),
    searchSpotify: async (query) => (await import('./spotify-resolver.js')).searchSpotifyTrack(query),
};

// Titles and authors come from outside (a direct link or a radio stream can send any length): they are cut before any
// pattern runs, and the pattern for brackets has nothing to try twice.
const titleOf = (track) => String(track?.title || '').slice(0, 300);
const BRACKETS = /[([][^()[\]]{0,100}[)\]]/g;
const UPLOAD_WORDS = /\b(official|video|audio|lyrics?|visuali[sz]er|hd|4k)\b/i;

/** Title and artist of a played track. YouTube uploads are "Artist - Song (Official Video)" by "ArtistVEVO" or "Artist - Topic". */
export function seedOf(track) {
    const title = titleOf(track), author = String(track?.author || '').slice(0, 200);
    if (/spotify\.com/.test(String(track?.url || '').slice(0, 200))) return { title, artist: author };
    const plain = title.replace(BRACKETS, (part) => (UPLOAD_WORDS.test(part) ? '' : part)).trim() || title;
    const [, artist, song] = /^(.{1,80}?)\s+[-–—]\s+(.+)$/.exec(plain) || [];
    return artist ? { title: song, artist } : { title: plain, artist: author.replace(/\s*-\s*Topic$|\s*VEVO$/i, '').trim() };
}

const norm = (t) => String(t || '').slice(0, 300).toLowerCase().replace(BRACKETS, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Up to WANT Spotify links of songs that did not just play: { urls, reason }. */
async function findSimilar({ history, source }, deps) {
    const seeds = history.map(seedOf).filter((s) => s.title && s.artist);
    // "Spyro <3 PS2" is not a new song after "Spyro": skip a title that has one already played in it, or the other way round.
    const played = [...history.map((t) => norm(t.title)), ...seeds.map((s) => norm(s.title))].filter(Boolean);
    const has = (long, short) => ` ${long} `.includes(` ${short} `);
    const isRepeat = (title) => { const n = norm(title); return !n || played.some((p) => has(n, p) || has(p, n)); };

    if (source === 'ai' && seeds.length) {
        const urls = [];
        const wanted = (await deps.recommend(seeds[0]).catch(() => null)) || [];
        for (const c of wanted.filter((r) => r?.title && !isRepeat(r.title)).slice(0, AI_LOOKUPS)) {
            const hit = await deps.searchSpotify(`${c.title} ${c.artist || ''}`.trim()).catch(() => null);
            if (!hit?.url || isRepeat(hit.title ?? c.title)) continue;
            urls.push(hit.url);
            played.push(norm(hit.title ?? c.title));
            if (urls.length === WANT) break;
        }
        if (urls.length) return { urls, reason: null };
    }
    const { items, reason } = await deps.radio().batch({
        seeds: seeds.slice(0, SEEDS), avoidNames: new Set(seeds.map((s) => nameKey(s.title, s.artist))), want: WANT, accept: async (item) => !isRepeat(item.title),
    });
    return { urls: items.map((i) => i.url), reason };
}

export async function continueQueue({ queue, player, source, requestedBy }, deps = live) {
    const guildId = queue.guild.id;
    const played = queue.history.tracks.toArray().slice(0, 50);
    if (!played.length || isClip(played[0])) return { added: [], reason: null };
    const history = played.filter((t) => !isClip(t));
    const { urls, reason } = await findSimilar({ history, source }, deps).catch((err) => ({ urls: [], reason: err.message }));

    const added = [];
    for (const url of urls) {
        const track = (await player.search(url, { requestedBy }).catch(() => null))?.tracks?.[0];
        if (track) added.push(track);
    }
    if (added.length) {
        for (const track of added) queue.addTrack(track);
        logger.info(`[Autoplay] Added ${added.length} similar songs in ${guildId}: ${added.map((t) => `${t.author} - ${t.title}`).join(' | ')}`);
        if (!queue.isPlaying()) await queue.node.play();
        return { added, reason: null };
    }

    const why = reason || 'the songs that were found could not be loaded';
    logger.warn(`[Autoplay] Nothing to go on with in ${guildId}: ${why}`);
    const channel = queue.guild.channels?.cache?.get(queue.metadata?.channelId);
    if (channel?.isTextBased?.()) {
        await channel.send({
            content: `Autoplay found no similar songs after **${titleOf(history[0]).slice(0, 200) || 'the last song'}**, so the music ends here. Add more with \`/music play\`.`,
            allowedMentions: { parse: [] },
        }).catch(() => {});
    }
    return { added, reason: why };
}

export default { continueQueue, seedOf };
