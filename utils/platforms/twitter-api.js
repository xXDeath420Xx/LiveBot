import axios from 'axios';
import { XMLParser } from 'fast-xml-parser';
import logger from '../logger.js';
import { fetchViaXFallback } from '../../core/feeds/x-fallback.js';

// Tweets come from FxTwitter's profile timeline (fetchViaFxTimeline). The public Nitter mirrors this used to fall back
// to are all gone (2026-11-22 audit: every one failed on every try, adding 5 timed-out requests to each FxTwitter
// miss), so the list is empty unless TWITTER_RSS_MIRRORS names working ones ("https://host/{username}/rss,...").
export function rssSourcesFrom(spec = process.env.TWITTER_RSS_MIRRORS || '') {
    return String(spec).split(',').map(s => s.trim()).filter(s => /^https:\/\/[^\s]+\{username\}/.test(s)).map(url => ({ type: 'nitter', url }));
}
const RSS_SOURCES = rssSourcesFrom();

// Track which instances are working
const instanceHealth = new Map();
const INSTANCE_COOLDOWN = 10 * 60 * 1000; // 10 minute cooldown for failed instances

// Cache for user data
const userCache = new Map();
const CACHE_DURATION = 2 * 60 * 1000; // 2 minute cache

/**
 * Mark a source as failed
 */
function markSourceFailed(sourceUrl) {
    instanceHealth.set(sourceUrl, { failedAt: Date.now() });
    logger.debug(`[Twitter API] Marked source as failed: ${sourceUrl.substring(0, 50)}...`);
}

/**
 * Mark a source as working
 */
function markSourceWorking(sourceUrl) {
    instanceHealth.delete(sourceUrl);
}

/**
 * Check if a source is on cooldown
 */
function isSourceOnCooldown(sourceUrl) {
    const health = instanceHealth.get(sourceUrl);
    return health && health.failedAt + INSTANCE_COOLDOWN > Date.now();
}

/**
 * Fetch tweets via RSS sources (Nitter/RssBridge)
 */
async function fetchViaRSS(username, count = 10) {
    if (!RSS_SOURCES.length) return [];
    const errors = [];

    for (const source of RSS_SOURCES) {
        const feedUrl = source.url.replace('{username}', username);

        if (isSourceOnCooldown(feedUrl)) {
            continue; // Skip recently failed sources
        }

        try {
            logger.info(`[Twitter API] Trying ${source.type}: ${feedUrl.substring(0, 60)}...`);

            const response = await axios.get(feedUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    'Accept': 'application/rss+xml, application/xml, text/xml, */*'
                },
                timeout: 15000,
                maxRedirects: 3
            });

            const parser = new XMLParser({ ignoreAttributes: false });
            const result = parser.parse(response.data);

            // Handle different RSS structures
            let items = null;
            if (result.rss?.channel?.item) {
                items = result.rss.channel.item;
            } else if (result.feed?.entry) {
                items = result.feed.entry;
            }

            if (!items) {
                throw new Error('No items in feed');
            }

            items = Array.isArray(items) ? items : [items];

            if (items.length === 0) {
                throw new Error('Empty feed');
            }

            markSourceWorking(feedUrl);
            logger.info(`[Twitter API] Success from ${source.type} - found ${items.length} items`);

            return items.slice(0, count).map(item => parseRSSItem(item, username, source.type));

        } catch (error) {
            markSourceFailed(feedUrl);
            errors.push(`${source.type}: ${error.message}`);
        }
    }

    logger.warn(`[Twitter API] All RSS sources failed for ${username}`);
    return null;
}

/**
 * Parse an RSS item into a standardized tweet object
 */
function parseRSSItem(item, username, sourceType) {
    // Handle different RSS formats
    const title = item.title?.['#text'] || item.title || '';
    const description = item.description?.['#text'] || item.description || item.content?.['#text'] || item.content || '';
    const link = item.link?.['@_href'] || item.link || item.guid?.['#text'] || item.guid || '';
    const pubDate = item.pubDate || item.published || item.updated || '';

    // Extract tweet ID from URL
    const id = extractTweetId(link);

    // Pick the richer text source. Nitter <title> is plaintext with real newlines
    // preserved; <description> is HTML. Clean both and prefer the longer one so
    // we keep whatever source has the most content.
    const cleanedDesc  = cleanTweetText(description);
    const cleanedTitle = cleanTweetText(title);
    let text = cleanedTitle.length > cleanedDesc.length ? cleanedTitle : cleanedDesc;
    // Strip leading "RT by @user:" Nitter-specific prefix so the body shows raw
    if (text.startsWith('RT by @' + username + ':')) {
        text = text.replace('RT by @' + username + ':', '').trim();
    }

    // Detect if it's a retweet or reply
    const isRetweet = title.startsWith('RT by') ||
                       text.startsWith('RT @') ||
                       text.includes('RT @');
    const isReply = text.startsWith('@') && !isRetweet;

    return {
        id: id,
        text: text,
        author: {
            username: username,
            name: username,
            avatar: null
        },
        created_at: pubDate ? new Date(pubDate).toISOString() : new Date().toISOString(),
        url: link.includes('twitter.com') || link.includes('x.com')
            ? link
            : `https://twitter.com/${username}/status/${id}`,
        media: extractMediaFromHtml(description),
        is_retweet: isRetweet,
        is_reply: isReply,
        metrics: {
            likes: 0,
            retweets: 0,
            replies: 0
        },
        source: sourceType
    };
}

/**
 * Fetch user info via FxTwitter API
 */
async function fetchViaFxTwitter(username) {
    try {
        const url = `https://api.fxtwitter.com/${username}`;
        logger.info(`[Twitter API] Trying FxTwitter: ${url}`);

        const response = await axios.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
            timeout: 10000
        });

        if (response.data?.code === 200 && response.data?.user) {
            const user = response.data.user;
            return {
                user: {
                    username: user.screen_name || username,
                    name: user.name || username,
                    avatar: user.avatar_url || null,
                    followers: user.followers || 0,
                    following: user.following || 0
                }
            };
        }

        return null;
    } catch (error) {
        logger.warn(`[Twitter API] FxTwitter failed for ${username}:`, error.message);
        return null;
    }
}

/**
 * Get tweet details via FxTwitter (for individual tweets)
 */
async function getTweetDetails(tweetUrl) {
    try {
        const match = tweetUrl.match(/(?:twitter|x)\.com\/(\w+)\/status\/(\d+)/);
        if (!match) return null;

        const [, username, tweetId] = match;
        const url = `https://api.fxtwitter.com/${username}/status/${tweetId}`;

        const response = await axios.get(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
            },
            timeout: 10000
        });

        if (response.data?.code === 200 && response.data?.tweet) {
            const tweet = response.data.tweet;
            return {
                id: tweet.id,
                text: tweet.text,
                author: {
                    username: tweet.author?.screen_name,
                    name: tweet.author?.name,
                    avatar: tweet.author?.avatar_url
                },
                created_at: tweet.created_at,
                url: tweet.url,
                media: tweet.media?.all?.map(m => ({
                    type: m.type,
                    url: m.url,
                    thumbnail: m.thumbnail_url
                })) || [],
                metrics: {
                    likes: tweet.likes || 0,
                    retweets: tweet.retweets || 0,
                    replies: tweet.replies || 0
                },
                source: 'fxtwitter'
            };
        }

        return null;
    } catch (error) {
        logger.warn(`[Twitter API] FxTwitter tweet fetch failed:`, error.message);
        return null;
    }
}

/**
 * Get user's recent tweets - tries multiple sources
 */
/**
 * A FxTwitter timeline status -> the tweet shape the callers use (same as parseRSSItem's).
 * A repost keeps its original author and id, marked with is_retweet (FxTwitter's `reposted_by`).
 */
function fxStatusToTweet(status, username) {
    const author = status.author || {};
    const media = [
        ...(status.media?.photos || []).map(p => ({ type: 'photo', url: p.url })),
        ...(status.media?.videos || []).map(v => ({ type: 'video', url: v.url, thumbnail: v.thumbnail_url || null })),
    ].filter(m => m.url);
    const screenName = author.screen_name || username;
    return {
        id: String(status.id),
        text: status.text || status.raw_text?.text || '',
        author: { username: screenName, name: author.name || screenName, avatar: author.avatar_url || null },
        created_at: status.created_timestamp
            ? new Date(status.created_timestamp * 1000).toISOString()
            : new Date(status.created_at || Date.now()).toISOString(),
        url: status.url || `https://x.com/${screenName}/status/${status.id}`,
        media,
        is_retweet: !!status.reposted_by,
        is_reply: !!status.replying_to,
        metrics: { likes: status.likes || 0, retweets: status.reposts || 0, replies: status.replies || 0 },
        source: 'fxtwitter',
    };
}

/**
 * Recent posts from FxTwitter's profile timeline, in timeline order (newest first; reposts sit where they
 * were reposted). The public Nitter instances below are mostly gone, so this is the primary source.
 */
async function fetchViaFxTimeline(username, count = 10) {
    const r = await fetchFxTimelineDetailed(username, count);
    return r.tweets;
}

// FxTwitter's timeline answers a random ~25-40 % of requests with 404 (measured 2026-11-21: 9 of 30 requests
// for an account that exists; 2026-11-22: 40 % for one account, in runs), and 5xx now and then. A failed fetch used
// to mean a whole missed cycle (5 min later). Retried here with a widening jittered pause (about 1, 2, 4 s); when
// every try was a 404, one more after FX_LATE_RETRY_MS, because the 404s come in short runs. A real "no such
// account" keeps answering 404 and still fails, as a soft failure (status 404) the feed logs quietly.
const FX_ATTEMPTS = 4;
export const FX_LATE_RETRY_MS = 20_000;
const RETRYABLE = new Set([404, 500, 502, 503, 504, 520, 522, 524]);
const pause = (ms) => new Promise(r => setTimeout(r, ms));
const backoffMs = (i) => 500 * 2 ** (i - 1) + Math.floor(Math.random() * 500);

/** Same as fetchViaFxTimeline, with the outcome: { tweets, ok, status, attempts }. */
async function fetchFxTimelineDetailed(username, count = 10, { attempts = FX_ATTEMPTS, get = axios.get, wait = pause, lateRetryMs = FX_LATE_RETRY_MS } = {}) {
    let last = null;
    let all404 = true;
    const total = attempts + (lateRetryMs > 0 ? 1 : 0);
    for (let i = 1; i <= total; i++) {
        if (i > attempts && !all404) break;       // the late try is only for a run of 404s
        try {
            const { data } = await get(`https://api.fxtwitter.com/2/profile/${encodeURIComponent(username)}/statuses`, {
                timeout: 15000,
                headers: { 'User-Agent': 'CertiFriedBot/1.0 (+https://certifriedmultitool.com)' },
            });
            const results = Array.isArray(data?.results) ? data.results : [];
            if (i > 1) logger.debug(`[Twitter API] FxTwitter timeline for ${username} answered on attempt ${i}`);
            return { tweets: results.slice(0, count).map(status => fxStatusToTweet(status, username)), ok: true, status: 200, attempts: i };
        } catch (error) {
            last = error.response?.status || error.code || error.message;
            if (error.response?.status !== 404) all404 = false;
            const retry = RETRYABLE.has(error.response?.status) || ['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN'].includes(error.code);
            if (!retry || i === total) break;
            await wait(i === attempts ? lateRetryMs : backoffMs(i));
        }
    }
    // A 404 run is FxTwitter's own flapping (or a deleted / protected account): not an error of ours.
    (last === 404 ? logger.info : logger.warn)(`[Twitter API] FxTwitter timeline failed for ${username}: ${last}${last === 404 ? ' (FxTwitter answers 404 in runs; the next check retries)' : ''}`);
    return { tweets: [], ok: false, status: last, attempts: Math.min(total, attempts + (all404 && lateRetryMs > 0 ? 1 : 0)) };
}

async function getUserTweets(username, count = 10) {
    return (await getUserTweetsDetailed(username, count)).tweets;
}

/**
 * Tweets plus whether the fetch worked: { tweets, ok, source, error, fallback }. `maxAgeMs` caps how old a cached
 * answer may be (the adaptive X poller asks for fresher data than the 2-minute default when an account is hot).
 *
 * The chain (2026-11-23, x-fallback-research.md §4): cache -> FxTwitter (its retries) -> the X cookie fallback
 * (core/feeds/x-fallback.js: only when FxTwitter FAILED, switched on, configured and within its rate budget) ->
 * TWITTER_RSS_MIRRORS (normally empty) -> skip. `source` says which one served: cache | fxtwitter | x-web | rss | none;
 * on a skip, `fallback` is the fallback's reason (fallback_disabled, fallback_rate_budget, fallback_session_invalid...).
 * `chain` replaces the three sources (tests).
 */
async function getUserTweetsDetailed(username, count = 10, { maxAgeMs = CACHE_DURATION, chain = null } = {}) {
    username = username.replace(/^@/, '').toLowerCase();
    const fxFetch = chain?.fx || fetchFxTimelineDetailed;
    const fallbackFetch = chain?.fallback || fetchViaXFallback;
    const rssFetch = chain?.rss || (RSS_SOURCES.length ? fetchViaRSS : null);

    // Check cache
    const cached = userCache.get(`tweets:${username}`);
    if (cached && Date.now() - cached.timestamp < Math.min(maxAgeMs, CACHE_DURATION)) {
        logger.debug(`[Twitter API] Using cached tweets for ${username}`);
        return { tweets: cached.data, ok: true, source: 'cache' };
    }
    const served = (tweets, source) => {
        if (tweets.length) userCache.set(`tweets:${username}`, { data: tweets, timestamp: Date.now() });
        return { tweets, ok: true, source };
    };

    const fx = await fxFetch(username, count);
    if (fx.tweets.length) return served(fx.tweets, 'fxtwitter');

    // FxTwitter failed: the cookie fallback (it decides itself whether it may send anything)
    let fb = null;
    if (!fx.ok) {
        try { fb = await fallbackFetch(username, count); } catch { fb = { ok: false, tweets: [], reason: 'fallback_upstream_error' }; }
        if (fb?.ok) return served(fb.tweets || [], 'x-web');
    }

    // RSS mirrors only when TWITTER_RSS_MIRRORS names some (also for an empty FxTwitter answer, as before)
    if (rssFetch) {
        const rss = await rssFetch(username, count);
        if (rss && rss.length > 0) return served(rss, 'rss');
    }

    // An account with no posts at all answers 200 with an empty list: that is not a failure.
    if (fx.ok) return { tweets: [], ok: true, source: 'fxtwitter' };
    if (fx.status !== 404) logger.warn(`[Twitter API] Could not fetch tweets for ${username}`);
    const why = fb?.reason || 'fallback_not_tried';
    return { tweets: [], ok: false, source: 'none', status: fx.status, soft: fx.status === 404, fallback: why, error: `FxTwitter ${fx.status}; ${why}` };
}

/**
 * Validate that a Twitter user exists
 */
async function validateUser(username) {
    username = username.replace(/^@/, '').toLowerCase();

    // Try FxTwitter first (fastest for validation)
    const fxData = await fetchViaFxTwitter(username);
    if (fxData?.user) {
        return {
            valid: true,
            username: fxData.user.username,
            name: fxData.user.name,
            avatar: fxData.user.avatar,
            source: 'fxtwitter'
        };
    }

    // Try RSS sources
    const tweets = await fetchViaRSS(username, 1);
    if (tweets && tweets.length > 0) {
        return {
            valid: true,
            username: username,
            source: 'rss'
        };
    }

    return { valid: false };
}

/**
 * Get user profile information
 */
async function getUserProfile(username) {
    username = username.replace(/^@/, '').toLowerCase();

    // Try FxTwitter for profile (has avatar)
    const fxData = await fetchViaFxTwitter(username);
    if (fxData?.user) {
        return fxData.user;
    }

    // Fallback to basic info
    const tweets = await fetchViaRSS(username, 1);
    if (tweets && tweets.length > 0) {
        return {
            username: username,
            name: tweets[0].author?.name || username,
            avatar: null
        };
    }

    return null;
}

// Helper functions

function extractTweetId(url) {
    if (!url) return null;
    const match = url.match(/status\/(\d+)/);
    return match ? match[1] : url;
}

function cleanTweetText(html) {
    if (!html) return '';
    return html
        // Paragraphs/divs → double newline (blank line between blocks)
        .replace(/<\/p>\s*<p[^>]*>/gi, '\n\n')
        .replace(/<p[^>]*>/gi, '')
        .replace(/<\/p>/gi, '')
        // Line breaks → single newline
        .replace(/<br\s*\/?>/gi, '\n')
        // Anchors: if href differs meaningfully from text, emit markdown link.
        // Rewrite Nitter hashtag-search URLs to x.com so hashtags stay clickable.
        .replace(/<a[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/gi, (_, href, text) => {
            const cleanHref = href
                .replace(/^https?:\/\/nitter\.[^/]+\/search\?f=tweets&q=%23/, 'https://x.com/hashtag/')
                .replace(/^https?:\/\/nitter\.[^/]+\//, 'https://x.com/');
            // If text already contains the URL (auto-linked in tweet body), just emit bare URL so
            // Discord's auto-link kicks in with the full `https://` prefix.
            if (text && cleanHref.toLowerCase().includes(text.toLowerCase().replace(/^https?:\/\//, ''))) {
                return cleanHref;
            }
            return `[${text}](${cleanHref})`;
        })
        // Strip any remaining tags
        .replace(/<[^>]+>/g, '')
        // HTML entities
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        // Collapse only horizontal whitespace runs; cap 3+ blank lines at 2
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .trim();
}

// Rewrite a Nitter-proxied media URL back to the real Twitter CDN.
//   https://nitter.net/pic/media%2FHGfHc1PagAEi2Lv.jpg
//   → https://pbs.twimg.com/media/HGfHc1PagAEi2Lv.jpg
// Also handles /pic/video/, /pic/orig/, /pic/enc/... patterns by best-effort decoding.
function rewriteNitterMediaUrl(url) {
    if (!url || typeof url !== 'string') return url;
    const m = url.match(/^https?:\/\/nitter\.[^/]+\/pic\/(.+)$/i);
    if (!m) return url;
    let decoded = m[1];
    try { decoded = decodeURIComponent(decoded); } catch { /* keep as-is */ }
    // decoded now looks like "media/HGfHc1PagAEi2Lv.jpg" or "video/amplify_video_thumb/..."
    if (decoded.startsWith('media/') || decoded.startsWith('ext_tw_video_thumb/') || decoded.startsWith('amplify_video_thumb/')) {
        return 'https://pbs.twimg.com/' + decoded;
    }
    if (decoded.startsWith('video/')) {
        // Nitter video proxy: we can only use the thumbnail portion reliably for embeds
        return 'https://pbs.twimg.com/' + decoded.replace(/^video\//, '');
    }
    return url;
}

function extractMediaFromHtml(html) {
    if (!html) return [];
    const media = [];
    const seen = new Set();

    const pushMedia = (type, rawUrl) => {
        if (!rawUrl) return;
        const url = rewriteNitterMediaUrl(rawUrl);
        if (!url || seen.has(url)) return;
        seen.add(url);
        media.push({ type, url });
    };

    // Inline <img src="...">
    for (const match of html.matchAll(/<img[^>]*src="([^"]*)"[^>]*>/gi)) {
        const url = match[1];
        if (url && !/emoji|avatar|icon|profile_images/.test(url)) {
            pushMedia('image', url);
        }
    }

    // Video thumbnails — Nitter sometimes includes poster URLs
    for (const match of html.matchAll(/<video[^>]*poster="([^"]*)"[^>]*>/gi)) {
        pushMedia('video', match[1]);
    }

    // Enclosure (media RSS)
    for (const match of html.matchAll(/<enclosure[^>]*url="([^"]*)"[^>]*type="(image|video)[^"]*"/gi)) {
        pushMedia(match[2] === 'video' ? 'video' : 'image', match[1]);
    }

    return media;
}

export {
    getUserTweets,
    getUserTweetsDetailed,
    fetchFxTimelineDetailed,
    fxStatusToTweet,
    getUserProfile,
    validateUser,
    getTweetDetails
};
