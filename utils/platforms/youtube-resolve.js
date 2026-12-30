/**
 * Resolve any YouTube channel reference to its canonical `UC…` channel id (the id the
 * RSS feed at /feeds/videos.xml?channel_id=UC… needs). Accepts: a bare UC id, a
 * /channel/UC… URL, an @handle (with or without @), a full handle/custom/user URL.
 *
 * No YouTube Data API key required — for handles/custom URLs it fetches the public
 * channel page and extracts the UC id from its canonical link / externalId (stable
 * fields YouTube has long exposed).
 */
const UC_RE = /^UC[A-Za-z0-9_-]{22}$/;
const UC_EXTRACT = [
  /"externalId":"(UC[A-Za-z0-9_-]{22})"/,
  /<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/,
  /"channelId":"(UC[A-Za-z0-9_-]{22})"/,
  /<meta itemprop="(?:identifier|channelId)" content="(UC[A-Za-z0-9_-]{22})"/,
  /\/channel\/(UC[A-Za-z0-9_-]{22})/, // last-resort: any /channel/UC… anywhere in the page
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// Only ever fetch these exact hosts (SSRF guard — the fetch target must be a real
// YouTube host, never inferred from an unanchored substring of attacker input).
const ALLOWED_HOSTS = new Set(['www.youtube.com', 'youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

// Decide what to do with the raw input: return {uc} if we already have the id, else {url} to fetch.
function plan(input) {
  let s = String(input ?? '').trim();
  if (!s) return null;
  if (UC_RE.test(s)) return { uc: s };

  // Normalise a scheme-less YouTube URL (e.g. "youtube.com/@x") so it parses as a URL.
  if (/^(?:www\.|m\.|music\.)?youtube\.com\//i.test(s) || /^youtu\.be\//i.test(s)) s = 'https://' + s;

  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch { throw new Error("That doesn't look like a valid URL."); }
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!ALLOWED_HOSTS.has(host)) throw new Error('Only youtube.com / youtu.be links are allowed.');
    const ch = u.pathname.match(/\/channel\/(UC[A-Za-z0-9_-]{22})/); // /channel/UC… → use id, no fetch
    if (ch) return { uc: ch[1] };
    // Rebuild a clean https URL from the validated host + path only (drops query/fragment/credentials).
    return { url: `https://${host}${u.pathname}` };
  }

  // Not a URL: a bare @handle / handle / name → fixed-host handle URL (host can't be attacker-controlled).
  const handle = s.replace(/^@/, '').split(/[/?#\s]/)[0];
  if (!handle) throw new Error('Enter a YouTube channel URL, @handle, or UC… ID.');
  return { url: `https://www.youtube.com/@${encodeURIComponent(handle)}` };
}

// Fetch with manual redirect handling — every hop's host is re-validated against the
// allowlist so a youtube.com URL can't bounce the server to an internal/attacker host
// (defense-in-depth on top of the initial-host check in plan()).
async function safeFetch(url) {
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    const res = await fetch(current, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
      redirect: 'manual',
      signal: AbortSignal.timeout(12000),
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error('Got an unexpected redirect from YouTube.');
      const next = new URL(loc, current);
      const host = next.hostname.toLowerCase().replace(/\.$/, '');
      if (next.protocol !== 'https:' || !ALLOWED_HOSTS.has(host)) {
        throw new Error('Only youtube.com / youtu.be links are allowed.');
      }
      current = next.toString();
      continue;
    }
    return res;
  }
  throw new Error('Too many redirects looking that up.');
}

/**
 * @returns {Promise<{ channelId: string }>}
 * @throws Error with a user-facing message if it can't be resolved.
 */
export async function resolveYouTubeChannelId(input) {
  const p = plan(input);
  if (!p) throw new Error('Enter a YouTube channel URL, @handle, or UC… ID.');
  if (p.uc) return { channelId: p.uc };

  let res;
  try {
    res = await safeFetch(p.url);
  } catch (err) {
    if (/only youtube|too many redirects|unexpected redirect/i.test(err.message)) throw err;
    throw new Error("Couldn't reach YouTube to look that up — try again, or paste the channel's UC… ID.");
  }
  if (!res.ok) throw new Error(`Couldn't find that YouTube channel (HTTP ${res.status}). Double-check the URL or @handle.`);
  const html = await res.text();
  for (const re of UC_EXTRACT) {
    const m = html.match(re);
    if (m) return { channelId: m[1] };
  }
  throw new Error("Couldn't read that channel's ID — make sure the URL/@handle is correct and the channel is public.");
}

/**
 * The handles (without the @) of channels given by their UC… codes: the name people know them by.
 * Data API channels.list, 1 quota unit per 50. A code it has no answer for is missing from the map.
 * @returns {Promise<Map<string, string>>}
 */
export async function youtubeHandles(ids, { key = process.env.YOUTUBE_API_KEY, fetchImpl = globalThis.fetch } = {}) {
  const out = new Map();
  const codes = [...new Set((ids || []).filter((id) => UC_RE.test(String(id ?? ''))))];
  if (!key) return out;
  for (let i = 0; i < codes.length; i += 50) {
    const url = `https://www.googleapis.com/youtube/v3/channels?part=snippet&maxResults=50&id=${codes.slice(i, i + 50).join(',')}&key=${encodeURIComponent(key)}`;
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res?.ok) continue;
    for (const ch of (await res.json().catch(() => null))?.items || []) {
      const handle = String(ch?.snippet?.customUrl || '').replace(/^@/, '').trim();
      if (handle) out.set(ch.id, handle);
    }
  }
  return out;
}

/*
 * The channel that owns a video (auto-track: a Discord "Streaming" status carries the live video's watch URL, not
 * the channel). Only fields that describe the page's own video are read; the generic patterns above would also
 * match channels in the recommendations.
 */
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const WATCH_EXTRACT = [
  /<meta itemprop="channelId" content="(UC[A-Za-z0-9_-]{22})"/,
  /"videoDetails":\{[^{}]*?"channelId":"(UC[A-Za-z0-9_-]{22})"/,
  /<span itemprop="author"[^>]*>\s*<link itemprop="url" href="https?:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})"/,
];

/** Pure: the owning channel id from a watch page's HTML, or null. */
export function channelIdFromWatchHtml(html) {
  const s = String(html ?? '');
  for (const re of WATCH_EXTRACT) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return null;
}

/**
 * @returns {Promise<string|null>} the UC… id of the channel that owns `videoId`; null when it cannot be read.
 * Uses the Data API (videos.list, 1 quota unit) when YOUTUBE_API_KEY is set, else the public watch page.
 */
export async function resolveYouTubeVideoChannelId(videoId, { key = process.env.YOUTUBE_API_KEY, fetchImpl = null } = {}) {
  if (!VIDEO_ID_RE.test(String(videoId ?? ''))) return null;
  if (key) {
    try {
      const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(videoId)}&key=${encodeURIComponent(key)}`;
      const res = await (fetchImpl || globalThis.fetch)(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) {
        const id = (await res.json())?.items?.[0]?.snippet?.channelId;
        if (UC_RE.test(String(id ?? ''))) return id;
      }
    } catch { /* fall through to the watch page */ }
  }
  try {
    const url = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const res = fetchImpl
      ? await fetchImpl(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(12000) })
      : await safeFetch(url);
    if (!res.ok) return null;
    return channelIdFromWatchHtml(await res.text());
  } catch {
    return null;
  }
}

export default resolveYouTubeChannelId;
