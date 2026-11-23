import logger from '../logger.js';
import { getBrowser, closeBrowser } from '../browserManager.js';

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
            game_name: result.game || result.title || 'No Category',
            viewer_count: result.viewers || 'N/A',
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

/** The Data API's view of a video we saw live; a live-check result while it is still live, else null. */
export async function checkKnownLiveVideo(channelId, { key = process.env.YOUTUBE_API_KEY, fetchImpl = globalThis.fetch, known = knownLive, now = Date.now() } = {}) {
    const k = known.get(channelId);
    if (!k || !key || now - k.at > KNOWN_VIDEO_MAX_AGE_MS) return null;
    try {
        const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet,liveStreamingDetails&id=${encodeURIComponent(k.videoId)}&key=${encodeURIComponent(key)}`;
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) return null;
        const item = (await res.json())?.items?.[0];
        const lsd = item?.liveStreamingDetails;
        if (!item || item.snippet?.liveBroadcastContent !== 'live' || !lsd || lsd.actualEndTime) {
            known.delete(channelId);
            return null;
        }
        const thumbs = item.snippet?.thumbnails || {};
        const viewers = Number(lsd.concurrentViewers);
        return {
            isLive: true, platform: 'youtube', username: channelId, url: `https://www.youtube.com/@${channelId}`,
            title: item.snippet?.title || null, thumbnailUrl: (thumbs.maxres || thumbs.high || thumbs.medium || thumbs.default)?.url || null,
            game: null, viewers: Number.isFinite(viewers) ? viewers : 'N/A', profileImageUrl: null,
            startedAt: lsd.actualStartTime || null, videoId: k.videoId, source: 'api',
        };
    } catch {
        return null;
    }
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

/**
 * Check YouTube channel for live stream using Playwright browser automation
 * @param {string} channelId - The YouTube channel ID
 * @returns {Promise<object>} - Object with isLive status and stream details
 */
async function checkYouTube(channelId) {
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
                const handleUrl = `https://www.youtube.com/@${channelId}`;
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

        // Fallback: Check HTML for live stream data with additional validation
        const html = await page.content();
        const hasIsLive = html.includes('"isLive":true') || html.includes('"isLiveContent":true');
        const watchUrlMatch = html.match(/\/watch\?v=([a-zA-Z0-9_-]{11})/);

        logger.info(`[YouTube Check] HTML detection - hasIsLive: ${hasIsLive}, hasWatchUrl: ${!!watchUrlMatch}`);

        // Additional validation: Check for actual active live stream indicators
        if (hasIsLive && watchUrlMatch) {
            // Check for specific indicators that the stream is CURRENTLY live (not just a video of ended stream)
            const hasWatchingNow = html.includes('watching now') || html.includes('viewers watching');
            const hasStartedStreaming = html.includes('Started streaming');
            const hasBadgeLive = html.includes('BADGE_STYLE_TYPE_LIVE_NOW');

            logger.info(`[YouTube Check] Additional validation - hasWatchingNow: ${hasWatchingNow}, hasStartedStreaming: ${hasStartedStreaming}, hasBadgeLive: ${hasBadgeLive}`);

            // Only consider it live if there are active stream indicators (not just cached HTML)
            if (hasWatchingNow || hasStartedStreaming || hasBadgeLive) {
                const watchUrl = `https://www.youtube.com${watchUrlMatch[0]}`;
                const handleUrl = `https://www.youtube.com/@${channelId}`;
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
