/**
 * Is a requested song in the queue already? It is with the same link, or with the same title by the same artist.
 *
 *   filterDuplicates(incoming, queued) → { accepted: Track[], rejected: { track, of }[] }    `of`: the song it is the same as
 *
 * What stands in brackets belongs to the title, unless it only says what kind of upload it is: "(Official Video)", "[HD]", "(feat. ...)",
 * "(Remastered 2011)". "(Live)", "(Remix)" and "[1 HOUR]" are other recordings, and so is one that is clearly longer or shorter.
 * Letters of every script count. A cover by somebody else is never the same song.
 */
const UPLOAD = new Set(('official audio video music mv lyric lyrics letra visualizer visualiser hd hq uhd 4k 8k remaster remastered explicit clean '
    + 'version original full song with topic color coded track').split(' '));
const GUEST = /^\s*(?:feat|ft|featuring|with|prod)\b/i;
const OTHER_LENGTH_MS = 30_000;

const wordsOf = (text) => String(text ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const aboutTheUpload = (inside) => GUEST.test(inside) || wordsOf(inside).every((w) => UPLOAD.has(w) || /^(?:19|20)\d\d$|^\d{3,4}p$/.test(w));

/** The words that make a title, "" for none. */
export function songKey(title) {
    const kept = String(title ?? '').replace(/[([【「『{]([^)\]】」』}]*)[)\]】」』}]/g, (all, inside) => (aboutTheUpload(inside) ? ' ' : ` ${inside} `));
    return wordsOf(kept.replace(/\s(?:feat|ft)\.?\s.*$/i, '')).join(' ');
}
const artistKey = (name) => wordsOf(String(name ?? '').replace(/\s-\sTopic$|VEVO$/i, '')).join(' ');

/** The address without what says where somebody found it. */
function linkKey(url) {
    try {
        const u = new URL(url);
        for (const extra of ['si', 'list', 'index', 'start_radio', 'pp', 'feature', 'utm_source']) u.searchParams.delete(extra);
        return u.href;
    } catch { return url || null; }
}

export function sameSong(a, b) {
    const link = linkKey(a.url);
    if (link && link === linkKey(b.url)) return true;
    const title = songKey(a.title), artist = artistKey(a.author);
    if (!title || !artist || title !== songKey(b.title) || artist !== artistKey(b.author)) return false;
    const [one, two] = [Number(a.durationMS) || 0, Number(b.durationMS) || 0];
    return !(one && two && Math.abs(one - two) > OTHER_LENGTH_MS);
}

export function filterDuplicates(incoming, queued) {
    const accepted = [], rejected = [];
    for (const track of incoming) {
        const of = queued.find((t) => sameSong(track, t)) ?? accepted.find((t) => sameSong(track, t));
        if (of) rejected.push({ track, of });
        else accepted.push(track);
    }
    return { accepted, rejected };
}
