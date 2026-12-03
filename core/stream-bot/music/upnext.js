/*
 * Stream bot music: "Up next" on the Now playing overlay (2026-12-02). The same order as !queue and the Music page: the
 * requests waiting (oldest first), then what autoplay has lined up (player.upcoming: the rest of the Spotify list, then the
 * radio songs). Pure; the music service feeds it (service.upNext) and tests/stream-bot-music-upnext.test.js checks it.
 *
 *   upNextList(queued, autoplay, n, { showRequester }) → [{ title, artist, label, request }]   at most n (1 to 5)
 *     queued     mstore.requestsWithStatus(profileId, 'queued') rows ({ title, artist, viewerName })
 *     autoplay   player.upcoming(profileId, n) ([{ item, from }])
 *     label      "Requested by <name>" ("Request" when the overlay hides who asked), or where an autoplay song comes from:
 *                "From Death's Bangers" (a Spotify list), "Similar song" (the radio)
 *   autoplayKey(autoplay) → string   what the overlay compares every few seconds to notice the autoplay list moved on
 */
export const UP_NEXT_MAX = 5;
export const UP_NEXT_DEFAULT = 3;

const clip = (s, n) => String(s ?? '').trim().slice(0, n);
export const upNextCount = (n) => {
    const v = Math.round(Number(n));
    return Number.isFinite(v) ? Math.max(1, Math.min(UP_NEXT_MAX, v)) : UP_NEXT_DEFAULT;
};

/** Where an autoplay song comes from, as a short line under it (player.upcoming's `from`, continue.js labels). */
export function sourceLabel(from) {
    const f = clip(from, 120);
    if (!f || f === 'Similar songs') return 'Similar song';
    if (f === 'Spotify: recently played') return 'From recently played on Spotify';
    if (f === 'Spotify playlist') return 'From a Spotify playlist';
    const album = f.match(/^Spotify album: (.+)$/);
    if (album) return `From the album ${album[1]}`;
    return `From ${f.replace(/^Spotify: /, '')}`;
}

export function upNextList(queued, autoplay, n, { showRequester = true } = {}) {
    const max = upNextCount(n);
    const out = [];
    for (const r of Array.isArray(queued) ? queued : []) {
        if (out.length >= max) break;
        if (!r) continue;
        const who = clip(r.viewerName, 60);
        out.push({ title: clip(r.title, 200) || 'Unknown', artist: clip(r.artist, 200), label: showRequester && who ? `Requested by ${who}` : 'Request', request: true });
    }
    for (const a of Array.isArray(autoplay) ? autoplay : []) {
        if (out.length >= max) break;
        if (!a?.item) continue;
        out.push({ title: clip(a.item.title, 200) || 'Unknown', artist: clip(a.item.artist, 200), label: sourceLabel(a.from), request: false });
    }
    return out;
}

export const autoplayKey = (autoplay) => (Array.isArray(autoplay) ? autoplay : []).map((a) => `${a?.item?.trackKey || a?.item?.title || ''}|${a?.from || ''}`).join('\n');

export default { upNextList, autoplayKey, sourceLabel, upNextCount, UP_NEXT_MAX, UP_NEXT_DEFAULT };
