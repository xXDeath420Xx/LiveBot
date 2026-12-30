import logger from '../logger.js';
import { getBrowser, closeBrowser } from '../browserManager.js';
import { channelUrl } from '../channel-url.js';

/**
 * Check if a YouTube channel is currently live using Playwright browser automation
 * @param {string} channelId - The YouTube channel ID (e.g., "UC1234567890")
 * @returns {Promise<boolean>} - True if the channel is live, false otherwise
 */
async function isStreamerLive(channelId) {
    try {
        logger.info(`[YouTube API] Checking if channel ${channelId} is live`);
        const result = await liveCheck(channelId);
        return result.isLive === true;
    } catch (error) {
        logger.error(`[YouTube API] Error checking live status for ${channelId}:`, { error });
        return false;
    }
}

/**
 * Get stream details for a live YouTube channel
 * @param {string} channelId - The YouTube channel ID
 * @returns {Promise<object|null>} - Stream details or null if not live
 */
async function getStreamDetails(channelId) {
    try {
        logger.info(`[YouTube API] Getting stream details for channel ${channelId}`);
        const result = await liveCheck(channelId);

        if (result.isLive !== true) {
            return null;
        }

        return {
            title: result.title || 'Unknown',
            // YouTube names no category, and often no viewer number: null, so the post leaves the line out.
            game_name: result.game || null,
            viewer_count: Number.isFinite(result.viewers) ? result.viewers : null,
            thumbnail_url: result.thumbnailUrl || null,
            // The watch page's liveBroadcastDetails.startTimestamp (null when the page did not carry it); the go-live
            // latency ledger and the "live for" line read it (core/feeds/latency-ledger.js recordGoLive).
            started_at: result.startedAt || null,
            url: result.url || null,
        };
    } catch (error) {
        logger.error(`[YouTube API] Failed to get stream details for ${channelId}:`, { error });
        return null;
    }
}

/*
 * One live check per channel, shared (audit D-2, 2026-11-22). The stream checker and the announcement updater both
 * call isStreamerLive() and then getStreamDetails(), and each call used to load the channel's /live page in a headless
 * browser (up to 2 x 45 s): four page loads per channel per pass, and the updater's 60 s budget ran out on most passes.
 *  1. A video already seen live is re-checked with the Data API (videos.list, liveStreamingDetails: 1 quota unit,
 *     no browser) while it is still live. When it has ended, the browser check below decides (a new stream may
 *     have started).
 *  2. Otherwise one browser check, whose result (or the check in flight) is reused for LIVE_MEMO_MS.
 */
export const LIVE_MEMO_MS = 60_000;
const KNOWN_VIDEO_MAX_AGE_MS = 24 * 3600_000;
const liveMemo = new Map();     // channelId -> { at, promise }
const knownLive = new Map();    // channelId -> { videoId, at }

/*
 * Which video a channel's /live page is about (2026-12-03). The rendered page also carries the "up next" sidebar, which is
 * often other channels' 24/7 streams; taking the first /watch?v= in the page posted their title, thumbnail and a start
 * time months back ("Deep Work Music…" for Fernhollow, "Tranquil Autumn Cafe Jazz…" for otisplays1), and the
 * known-video re-check then kept the streamer "live" on that stream for up to 24 h.
 */
const VIDEO_ID = '[a-zA-Z0-9_-]{11}';

/** The page's own video: the canonical watch link, then the player's videoDetails, then og:url; null on a channel page. */
export function pageVideoId(html) {
    const s = String(html || '');
    const m = s.match(new RegExp(`<link rel="canonical" href="https://www\\.youtube\\.com/watch\\?v=(${VIDEO_ID})"`))
        || s.match(new RegExp(`"videoDetails"\\s*:\\s*\\{\\s*"videoId"\\s*:\\s*"(${VIDEO_ID})"`))
        || s.match(new RegExp(`<meta property="og:url" content="https://www\\.youtube\\.com/watch\\?v=(${VIDEO_ID})"`));
    return m ? m[1] : null;
}

/** The channel (UC…) a page belongs to: canonical /channel/ link, the player's channelId, or the itemprop identifier. */
export function pageChannelId(html) {
    const s = String(html || '');
    const m = s.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)
        || s.match(/"videoDetails"\s*:\s*\{[^{}]*?"channelId"\s*:\s*"(UC[\w-]{22})"/)
        || s.match(/<meta itemprop="(?:identifier|channelId)" content="(UC[\w-]{22})"/);
    return m ? m[1] : null;
}

/** Every distinct watch id in the page, in order (at most `max`). */
export function pageWatchIds(html, max = 50) {
    return [...new Set([...String(html || '').matchAll(new RegExp(`/watch\\?v=(${VIDEO_ID})`, 'g'))].map((m) => m[1]))].slice(0, max);
}

/** videos.list for up to 50 ids (1 quota unit); the items, or null when the API could not answer. */
async function fetchVideos(ids, { key, fetchImpl }) {
    if (!key || !ids.length) return null;
    try {
        const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails&id=${ids.map(encodeURIComponent).join(',')}&key=${encodeURIComponent(key)}`;
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return null;
        return (await res.json())?.items || [];
    } catch {
        return null;
    }
}

/*
 * The UC… id behind a handle (channels.list forHandle, 1 quota unit), cached. The rendered /live page cannot be trusted
 * for it: YouTube's app sets the canonical link to "undefined" and drops the player data once the page is running.
 * A stored UC… id is used as is. null when the API has no such handle; undefined when it could not answer.
 */
const handleToUc = new Map();   // handle (lowercase) -> UC… id
export async function channelUcFor(handle, { key = process.env.YOUTUBE_API_KEY, fetchImpl = globalThis.fetch, cache = handleToUc } = {}) {
    const h = String(handle || '').trim().replace(/^@/, '');
    if (/^UC[\w-]{22}$/.test(h)) return h;
    if (!h) return null;
    const hit = cache.get(h.toLowerCase());
    if (hit) return hit;
    if (!key) return undefined;
    try {
        const url = `https://www.googleapis.com/youtube/v3/channels?part=id&forHandle=${encodeURIComponent('@' + h)}&key=${encodeURIComponent(key)}`;
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return undefined;
        const id = (await res.json())?.items?.[0]?.id || null;
        if (id) cache.set(h.toLowerCase(), id);
        return id;
    } catch {
        return undefined;
    }
}

const isLiveItem = (item) => item?.snippet?.liveBroadcastContent === 'live' && item.liveStreamingDetails && !item.liveStreamingDetails.actualEndTime;

/** A live-check result from a videos.list item. */
function liveResultFromItem(channelId, item) {
    const lsd = item.liveStreamingDetails;
    const thumbs = item.snippet?.thumbnails || {};
    const viewers = Number(lsd.concurrentViewers);
    return {
        isLive: true, platform: 'youtube', username: channelId, url: channelUrl('youtube', channelId),
        title: item.snippet?.title || null, thumbnailUrl: (thumbs.maxres || thumbs.high || thumbs.medium || thumbs.default)?.url || null,
        game: null, viewers: Number.isFinite(viewers) ? viewers : 'N/A', profileImageUrl: null,
        startedAt: lsd.actualStartTime || null, videoId: item.id, source: 'api',
    };
}

/**
 * Confirm a /live page with the Data API. When the page names its own video, that video must be live. Otherwise a live
 * video in the page counts only when it belongs to the tracked channel (the handle's UC… id, else the page's). A result,
 * null (not live), or undefined when the API could not answer (no key, error): the caller then decides from the page.
 */
export async function confirmLiveFromPage(channelId, html, { key = process.env.YOUTUBE_API_KEY, fetchImpl = globalThis.fetch, cache } = {}) {
    if (!key) return undefined;
    const own = pageVideoId(html);
    let owner = null;
    if (!own) {
        owner = await channelUcFor(channelId, { key, fetchImpl, ...(cache ? { cache } : {}) });
        if (owner === undefined) return undefined;
        owner = owner || pageChannelId(html);
        if (!owner) return null;
    }
    const ids = own ? [own] : pageWatchIds(html);
    if (!ids.length) return null;
    const items = await fetchVideos(ids, { key, fetchImpl });
    if (!items) return undefined;
    const hit = items.find((it) => isLiveItem(it) && (own ? it.id === own : it.snippet?.channelId === owner));
    return hit ? liveResultFromItem(channelId, hit) : null;
}

/**
 * The replay of a channel's most recent finished live stream, for the "stream has ended" edit: { url, title, label }
 * or null. Uploads playlist (newest 10) + videos.list, about 2 quota units (plus the cached handle lookup). Only a
 * broadcast that has ended counts, and when `startedAt` is known it must have started no earlier than 15 minutes
 * before it (so an older replay is never passed off as this stream's). Private or removed replays are not in the
 * playlist, so they give null. Never throws.
 */
export async function getLatestLiveReplay(handle, { startedAt = null, key = process.env.YOUTUBE_API_KEY, fetchImpl = globalThis.fetch, now = Date.now(), cache } = {}) {
    try {
        if (!key) return null;
        const uc = await channelUcFor(handle, { key, fetchImpl, ...(cache ? { cache } : {}) });
        if (!uc) return null;
        const res = await fetchImpl(`https://www.googleapis.com/youtube/v3/playlistItems?part=contentDetails&maxResults=10&playlistId=UU${uc.slice(2)}&key=${encodeURIComponent(key)}`,
            { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return null;
        const ids = ((await res.json())?.items || []).map((i) => i?.contentDetails?.videoId).filter(Boolean);
        const items = await fetchVideos(ids, { key, fetchImpl });
        if (!items) return null;
        const startedMs = startedAt ? Date.parse(startedAt) : NaN;
        const earliest = Number.isFinite(startedMs) ? startedMs - 15 * 60_000 : now - 12 * 3600_000;
        const ended = items
            .filter((it) => it.liveStreamingDetails?.actualStartTime && it.liveStreamingDetails.actualEndTime)
            .filter((it) => Date.parse(it.liveStreamingDetails.actualStartTime) >= earliest)
            .sort((a, b) => Date.parse(b.liveStreamingDetails.actualStartTime) - Date.parse(a.liveStreamingDetails.actualStartTime));
        const hit = ended[0];
        return hit ? { url: `https://www.youtube.com/watch?v=${hit.id}`, title: hit.snippet?.title || null, label: 'Watch the replay' } : null;
    } catch {
        return null;
    }
}

/** The Data API's view of a video we saw live; a live-check result while it is still live, else null. */
export async function checkKnownLiveVideo(channelId, { key = process.env.YOUTUBE_API_KEY, fetchImpl = globalThis.fetch, known = knownLive, now = Date.now() } = {}) {
    const k = known.get(channelId);
    if (!k || !key || now - k.at > KNOWN_VIDEO_MAX_AGE_MS) return null;
    const items = await fetchVideos([k.videoId], { key, fetchImpl });
    if (!items) return null;
    const item = items[0];
    if (!isLiveItem(item)) {
        known.delete(channelId);
        return null;
    }
    return liveResultFromItem(channelId, { ...item, id: item.id || k.videoId });
}

async function liveCheck(channelId) {
    const viaApi = await checkKnownLiveVideo(channelId);
    if (viaApi) return viaApi;
    const hit = liveMemo.get(channelId);
    if (hit && Date.now() - hit.at < LIVE_MEMO_MS) return hit.promise;
    const promise = checkYouTube(channelId).then((r) => {
        if (r?.isLive === true && r.videoId) knownLive.set(channelId, { videoId: r.videoId, at: Date.now() });
        else if (r?.isLive === false) knownLive.delete(channelId);
        return r;
    });
    liveMemo.set(channelId, { at: Date.now(), promise });
    if (liveMemo.size > 2000) for (const [k, v] of liveMemo) if (Date.now() - v.at > LIVE_MEMO_MS) liveMemo.delete(k);
    promise.catch(() => liveMemo.delete(channelId));
    return promise;
}

/**
 * The broadcast's start time from a YouTube watch page: liveBroadcastDetails.startTimestamp in the player response
 * (or the microformat), as an ISO string; null when absent, not a time, or in the future (a scheduled stream).
 */
export function parseLiveStartTime(html, now = Date.now()) {
    const m = String(html || '').match(/"liveBroadcastDetails"\s*:\s*\{[^{}]*?"startTimestamp"\s*:\s*"([^"]+)"/)
        || String(html || '').match(/"startTimestamp"\s*:\s*"(\d{4}-\d\d-\d\dT[^"]+)"/);
    if (!m) return null;
    const ms = Date.parse(m[1]);
    if (!Number.isFinite(ms) || ms > now + 5 * 60_000 || ms < now - 30 * 86_400_000) return null;
    return new Date(ms).toISOString();
}

/*
 * The live check over plain HTTPS (2026-12-23). The browser check launched a fresh Chromium per channel check, about
 * 7,700 a day (~800 MB each while it ran), and every live stream it caught that day was found from the page text and
 * the Data API, never from anything only a browser sees. YouTube serves /live without JavaScript: a channel that is
 * live gets the watch page of its stream (from this server, a cut-down one behind "confirm you're not a bot", which
 * still names the video and says "watching now"), and one that is not gets its channel page. The same markers and
 * the same Data API confirmation decide as before (decideFromLivePage). Only a failed request falls back to the browser.
 */
const PAGE_HEADERS = {
    'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    'accept-language': 'en-US,en;q=0.9',
    // Past the EU consent interstitial, which would otherwise replace the page.
    cookie: 'SOCS=CAI; CONSENT=YES+1',
};

function decodeEntities(s) {
    return String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
}

/** Title, thumbnail and avatar from a /live page's HTML (each null when absent). */
export function pageMeta(html) {
    const h = String(html || '');
    const og = (prop) => { const m = h.match(new RegExp(`<meta property="og:${prop}" content="([^"]*)"`)); return m && m[1] ? decodeEntities(m[1]) : null; };
    const overlay = h.match(/"playerOverlayVideoDetailsRenderer":\{"title":\{"simpleText":"((?:[^"\\]|\\.)*)"/);
    const titleTag = h.match(/<title>([^<]*)<\/title>/);
    const fromTag = titleTag ? decodeEntities(titleTag[1]).replace(/\s*-\s*YouTube\s*$/, '').trim() : '';
    let title = og('title') || (overlay ? JSON.parse(`"${overlay[1]}"`) : null) || fromTag || null;
    // The channel page's own avatar, else (on a live stream's watch page) the video owner's.
    const avatar = h.match(/"avatar":\{"thumbnails":\[\{"url":"(https:\/\/yt3\.[^"]+)"/)
        || h.match(/"videoOwnerRenderer":\{"thumbnail":\{"thumbnails":\[\{"url":"(https:\/\/yt3\.[^"]+)"/);
    return { title, thumbnailUrl: og('image'), profileImageUrl: avatar ? avatar[1] : null };
}

/**
 * A channel's /live page over HTTPS: { html } for the first of the @handle and /channel/ forms that exists, null when
 * neither does (404). Throws on anything else (network, timeout, 429, 5xx), which sends the caller to the browser.
 */
export async function fetchLivePage(channelId, { fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
    const id = encodeURIComponent(channelId);
    for (const url of [`https://www.youtube.com/@${id}/live`, `https://www.youtube.com/channel/${id}/live`]) {
        const res = await fetchImpl(url, { headers: PAGE_HEADERS, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 404) continue;
        if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
        return { html: await res.text(), url };
    }
    return null;
}

/**
 * The live decision from a /live page's HTML: the browser check's page-text rules, unchanged. Live markers plus an
 * active-stream marker, then the Data API says which video is live and whether it is this channel's; without an API
 * answer only the page's own video may be announced.
 */
export async function decideFromLivePage(channelId, html, { confirm = confirmLiveFromPage } = {}) {
    const { title, thumbnailUrl, profileImageUrl } = pageMeta(html);
    const notLive = { isLive: false, profileImageUrl };
    const hasIsLive = html.includes('"isLive":true') || html.includes('"isLiveContent":true');
    const hasWatchUrl = /\/watch\?v=[a-zA-Z0-9_-]{11}/.test(html);
    if (!hasIsLive || !hasWatchUrl) return notLive;
    const active = html.includes('watching now') || html.includes('viewers watching') || html.includes('Started streaming')
        || html.includes('BADGE_STYLE_TYPE_LIVE_NOW');
    if (!active) {
        logger.info(`[YouTube Check] ${channelId}: live markers but no active stream indicators (cached/ended stream)`);
        return notLive;
    }
    const confirmed = await confirm(channelId, html);
    if (confirmed) {
        logger.info(`[YouTube Check] Channel ${channelId} is LIVE (confirmed by the Data API, video ${confirmed.videoId}): ${confirmed.title}`);
        return { ...confirmed, profileImageUrl, startedAt: confirmed.startedAt || parseLiveStartTime(html) };
    }
    if (confirmed === null) {
        logger.info(`[YouTube Check] Channel ${channelId} is not live (Data API: no live video of this channel on the page)`);
        return notLive;
    }
    const ownVideoId = pageVideoId(html);
    if (!ownVideoId) {
        logger.info(`[YouTube Check] Channel ${channelId}: page looks live but names no video of its own and the Data API did not answer; not announcing`);
        return notLive;
    }
    logger.info(`[YouTube Check] Channel ${channelId} is LIVE: ${title}`);
    return {
        isLive: true,
        platform: 'youtube',
        username: channelId,
        url: channelUrl('youtube', channelId),
        title,
        thumbnailUrl,
        game: null,
        viewers: 'N/A',
        profileImageUrl,
        startedAt: parseLiveStartTime(html),
        videoId: ownVideoId,
    };
}

/** Check a YouTube channel for a live stream: plain HTTPS first, the browser only when YouTube could not be reached. */
async function checkYouTube(channelId, { fetchImpl = globalThis.fetch, browserCheck = checkYouTubeWithBrowser } = {}) {
    let page;
    try {
        page = await fetchLivePage(channelId, { fetchImpl });
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        logger.warn(`[YouTube Check] ${channelId}: HTTPS check failed (${message}); falling back to the browser`);
        return browserCheck(channelId);
    }
    if (!page) {
        logger.info(`[YouTube Check] ${channelId}: no such channel (both URL forms 404)`);
        return { isLive: false, profileImageUrl: null };
    }
    try {
        return await decideFromLivePage(channelId, page.html);
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`[Check YouTube Error] for channel ID "${channelId}": ${message}`);
        return { isLive: 'unknown', profileImageUrl: null };
    }
}
export { checkYouTube as _checkYouTubeForTests };

/**
 * The old check: the channel's /live page in a headless browser. Now only the fallback for when YouTube cannot be
 * reached over plain HTTPS (see checkYouTube).
 * @param {string} channelId - The YouTube channel ID
 * @returns {Promise<object>} - Object with isLive status and stream details
 */
async function checkYouTubeWithBrowser(channelId) {
    logger.info(`[YouTube Check] Starting for channel ID/username: ${channelId}`);
    const defaultResponse = { isLive: false, profileImageUrl: null };
    let browser = null;

    try {
        browser = await getBrowser();
        if (!browser) {
            logger.error('[YouTube Check] Browser not available.');
            return defaultResponse;
        }

        const page = await browser.newPage();
        page.on('crash', () => logger.error(`[YouTube Check] Page crashed for ${channelId}`));

        // Try @ handle format first (most reliable for modern channels)
        let url = `https://www.youtube.com/@${channelId}/live`;

        logger.info(`[YouTube Check] Trying @ handle format: ${url}`);
        await page.goto(url, { waitUntil: "networkidle", timeout: 45000 }).catch(() => {});

        // Check if we were redirected away - might need channel ID format instead
        if (!page.url().includes(channelId) && !page.url().includes('/watch')) {
            logger.info(`[YouTube Check] @ format didn't work for ${channelId}, trying channel ID format...`);
            url = `https://www.youtube.com/channel/${channelId}/live`;
            await page.goto(url, { waitUntil: "networkidle", timeout: 45000 }).catch(() => {});
        }

        // If still redirected away after both attempts, channel/user doesn't exist
        if (!page.url().includes(channelId) && !page.url().includes('/watch')) {
            logger.info(`[YouTube Check] Both formats failed for ${channelId}. Final URL: ${page.url()}`);
            return { ...defaultResponse, profileImageUrl: null };
        }

        // Try to get profile image
        const profileImageUrl = await page.locator('#avatar #img').getAttribute('src').catch(() => null);

        // If the page redirected to /watch, the user is live
        const currentUrl = page.url();
        logger.info(`[YouTube Check] Final page URL: ${currentUrl}`);

        if (currentUrl.includes('/watch?v=')) {
            // Extract video ID from URL
            const videoIdMatch = currentUrl.match(/watch\?v=([a-zA-Z0-9_-]{11})/);
            if (videoIdMatch) {
                const handleUrl = channelUrl('youtube', channelId);
                const title = await page.title().then(t => t.replace(' - YouTube', '').trim());
                const thumbnailUrl = await page.locator('meta[property="og:image"]').getAttribute('content').catch(() => null);
                const startedAt = parseLiveStartTime(await page.content().catch(() => ''));

                logger.info(`[YouTube Check] Channel ${channelId} is LIVE (detected via URL redirect): ${title}`);
                logger.info(`[YouTube Check] Returning URL (redirect path): ${handleUrl}`);
                return {
                    isLive: true,
                    platform: 'youtube',
                    username: channelId,
                    url: handleUrl,  // Use @ handle URL for consistency
                    title: title,
                    thumbnailUrl: thumbnailUrl,
                    game: null,
                    viewers: 'N/A',
                    profileImageUrl: profileImageUrl,
                    startedAt,
                    videoId: videoIdMatch[1]
                };
            }
        }

        // Fallback: the page stayed on /live. Check HTML for live stream data with additional validation
        const html = await page.content();
        const hasIsLive = html.includes('"isLive":true') || html.includes('"isLiveContent":true');
        const hasWatchUrl = /\/watch\?v=[a-zA-Z0-9_-]{11}/.test(html);

        logger.info(`[YouTube Check] HTML detection - hasIsLive: ${hasIsLive}, hasWatchUrl: ${hasWatchUrl}`);

        // Additional validation: Check for actual active live stream indicators
        if (hasIsLive && hasWatchUrl) {
            // Check for specific indicators that the stream is CURRENTLY live (not just a video of ended stream)
            const hasWatchingNow = html.includes('watching now') || html.includes('viewers watching');
            const hasStartedStreaming = html.includes('Started streaming');
            const hasBadgeLive = html.includes('BADGE_STYLE_TYPE_LIVE_NOW');

            logger.info(`[YouTube Check] Additional validation - hasWatchingNow: ${hasWatchingNow}, hasStartedStreaming: ${hasStartedStreaming}, hasBadgeLive: ${hasBadgeLive}`);

            // Only consider it live if there are active stream indicators (not just cached HTML). These markers can come
            // from the "up next" sidebar too, so which video is live (and whether it is this channel's) is the Data
            // API's call. Asking only here keeps the cost to the few checks a day that look live (3 of ~6,260 on 2026-12-03).
            if (hasWatchingNow || hasStartedStreaming || hasBadgeLive) {
                const confirmed = await confirmLiveFromPage(channelId, html);
                if (confirmed) {
                    logger.info(`[YouTube Check] Channel ${channelId} is LIVE (confirmed by the Data API, video ${confirmed.videoId}): ${confirmed.title}`);
                    return { ...confirmed, profileImageUrl, startedAt: confirmed.startedAt || parseLiveStartTime(html) };
                }
                if (confirmed === null) {
                    logger.info(`[YouTube Check] Channel ${channelId} is not live (Data API: no live video of this channel on the page)`);
                    return { ...defaultResponse, profileImageUrl };
                }
                // No API answer: only the page's own video may be announced, never a sidebar link.
                const ownVideoId = pageVideoId(html);
                if (!ownVideoId) {
                    logger.info(`[YouTube Check] Channel ${channelId}: page looks live but names no video of its own and the Data API did not answer; not announcing`);
                    return { ...defaultResponse, profileImageUrl };
                }
                const watchUrlMatch = [`/watch?v=${ownVideoId}`, ownVideoId];
                const handleUrl = channelUrl('youtube', channelId);
                const title = await page.title().then(t => t.replace(' - YouTube', '').trim());
                const thumbnailUrl = await page.locator('meta[property="og:image"]').getAttribute('content').catch(() => null);

                logger.info(`[YouTube Check] Channel ${channelId} is LIVE: ${title}`);
                logger.info(`[YouTube Check] Returning URL: ${handleUrl}`);
                return {
                    isLive: true,
                    platform: 'youtube',
                    username: channelId,
                    url: handleUrl,  // Use @ handle URL instead of watch URL
                    title: title,
                    thumbnailUrl: thumbnailUrl,
                    game: null,
                    viewers: 'N/A',
                    profileImageUrl: profileImageUrl,
                    startedAt: parseLiveStartTime(html),
                    videoId: watchUrlMatch[1]
                };
            } else {
                logger.info(`[YouTube Check] HTML markers found but no active stream indicators (cached/ended stream)`);
            }
        }

        logger.info(`[YouTube Check] Channel ${channelId} is not live`);
        return { ...defaultResponse, profileImageUrl: profileImageUrl };

    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error(`[Check YouTube Error] for channel ID "${channelId}": ${errorMessage}`);
        return { isLive: 'unknown', profileImageUrl: null };
    } finally {
        if (browser) {
            await closeBrowser(browser);
        }
        logger.info(`[YouTube Check] Finished for channel ID: ${channelId}`);
    }
}

export { isStreamerLive, getStreamDetails };
