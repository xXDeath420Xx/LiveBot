import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { getUserTweets, getUserTweetsDetailed, getUserProfile, validateUser } from '../utils/platforms/twitter-api.js';
import { claimPost, markSent, releaseClaim, knownIds, contentHash, twitterIdToMs } from './feeds/latency-ledger.js';
import { reportOk, reportFail } from './feeds/feed-health.js';
import { noteCheck, tellServers } from './feeds/x-gone.js';
import { buildFeedContent } from './feed-message.js';
import { resolveFeedTarget, pingProblem } from './feed-target.js';
import { pollsGuild } from './guild-presence-logic.js';
import { announceSocialPost } from './stream-bot/channel-basics/social-chat.js';   // wave A: new posts in stream chat

// Cache for profile avatars
const avatarCache = new Map();
const AVATAR_CACHE_DURATION = 30 * 60 * 1000; // 30 minutes

/**
 * Check all Twitter feeds and post new content (one bot client's servers). Kept for callers that still
 * run per client; the scheduler now uses pollTwitterAccount() through the adaptive X poller
 * (core/feeds/x-poller.js), which fetches each account once for every server that follows it.
 */
async function checkTwitterFeeds(client) {
    try {
        const [allFeeds] = await pool.execute('SELECT * FROM twitter_feeds');
        // Only the feeds of servers this bot serves (H-315): a server no bot is in is not polled.
        const feeds = allFeeds.filter(feed => pollsGuild(client, feed.guild_id, global.botManager));
        if (feeds.length === 0) return;

        logger.debug(`[TwitterFeed] Checking ${feeds.length} Twitter feeds...`);

        // Process feeds in parallel batches of 3
        const batchSize = 3;
        for (let i = 0; i < feeds.length; i += batchSize) {
            const batch = feeds.slice(i, i + batchSize);
            await Promise.all(batch.map(feed => processTwitterFeed(feed, client)));
        }
    } catch (error) {
        logger.error('[TwitterFeed] Error checking Twitter feeds:', error);
    }
}

/** The bot client that serves a server's feeds (core/guild-presence-logic.js pollsGuild), or null. */
export function feedClientFor(guildId, botManager = global.botManager) {
    if (!botManager?.clients) return null;
    for (const c of (botManager.allClientValues?.() || botManager.clients.values())) if (pollsGuild(c, guildId, botManager)) return c;
    return null;
}

/**
 * Fetch one X account once and run every feed that follows it (any server, each through the bot that
 * serves it). Reports the account's health; throws when the fetch failed (the poller backs off).
 * Returns { posted, newestAt } for the adaptive poller.
 * @param {string} username
 * @param {object[]} feeds      twitter_feeds rows for this account
 * @param {{path?: string, maxAgeMs?: number}} [opts]
 */
async function pollTwitterAccount(username, feeds, { path = 'poll', maxAgeMs, read = getUserTweetsDetailed, clientFor = feedClientFor } = {}) {
    const user = String(username).replace(/^@/, '').toLowerCase();
    // Servers no bot of ours is in are not fetched for (H-315), same as the per-client check.
    const served = feeds.map(f => [f, clientFor(f.guild_id)]).filter(([, c]) => c);
    if (!served.length) return { posted: 0, newestAt: null };
    const detectedAt = Date.now();
    // 20 posts, not 10: FxTwitter answers 404 in runs, and an account that posts a lot could roll more than 10 new
    // posts past last_tweet_id during one run (selectNewTweets would then fall back to the snowflake comparison).
    const r = await read(user, 20, { maxAgeMs });
    // servedBy: which source answered (fxtwitter / x-web / rss / none), shown on /super-admin/x-feeds; a cache hit keeps the last one
    const servedBy = r.source && r.source !== 'cache' ? r.source : undefined;
    // The reader answers, but an account we have posted from shows nothing at all: private, suspended, renamed, or X
    // hides it. For the people waiting for its posts that is a failure, so it counts as one.
    const vanished = r.ok && !r.tweets.length && served.some(([f]) => f.last_tweet_id);
    if (r.ok && !vanished) reportOk(`twitter:${user}`, { platform: 'twitter', label: `X @${user}`, servedBy });
    else {
        reportFail(`twitter:${user}`, vanished ? 'no posts visible' : r.error || 'fetch failed', { platform: 'twitter', label: `X @${user}`, servedBy: servedBy || 'none' });
    }
    await noteCheck(user, feeds, r.ok && !vanished);
    if (!r.ok || vanished) await tellServers(user, served);
    if (!r.ok) {
        const err = new Error(r.error || 'fetch failed');
        if (r.soft) err.soft = true;    // FxTwitter's 404 runs: the poller backs off without an error log
        throw err;
    }
    let posted = 0;
    for (const [feed, client] of served) {
        posted += await processTwitterFeed(feed, client, { tweets: r.tweets, detectedAt, path });
    }
    const newest = r.tweets.map(t => (t.is_retweet ? null : twitterIdToMs(t.id))).filter(Boolean);
    return { posted, newestAt: newest.length ? Math.max(...newest) : null };
}

/**
 * Which of the fetched tweets (newest first) are new for this feed, oldest first.
 * Pure. `known` holds ids the ledger already has for this channel.
 *  - Normally: everything above last_tweet_id in timeline order.
 *  - last_tweet_id not in the list (deleted tweet, or more than a page arrived): originals newer than it
 *    by snowflake time; reposts are skipped then, because a repost keeps the ORIGINAL (older) id.
 *  - No last_tweet_id yet (a new feed): only the newest one, so adding a feed does not post a page of history.
 */
export function selectNewTweets(tweets, lastTweetId, known = new Set()) {
    const list = tweets.filter(t => t?.id);
    const big = (v) => { try { return BigInt(String(v)); } catch { return null; } };
    let fresh;
    if (!lastTweetId) {
        fresh = list.slice(0, 1);
    } else {
        const idx = list.findIndex(t => String(t.id) === String(lastTweetId));
        if (idx >= 0) fresh = list.slice(0, idx);
        else {
            const last = big(lastTweetId);
            fresh = last == null ? [] : list.filter(t => !t.is_retweet && big(t.id) != null && big(t.id) > last);
        }
    }
    return fresh.filter(t => !known.has(String(t.id))).reverse();
}

/**
 * Process a single Twitter feed. With `opts.tweets` it uses tweets already fetched (pollTwitterAccount);
 * without, it fetches them itself. Returns how many tweets it posted.
 */
async function processTwitterFeed(feed, client, opts = {}) {
    try {
        const username = feed.twitter_username.replace(/^@/, '');
        const detectedAt = opts.detectedAt || Date.now();
        const path = opts.path || 'poll';

        // Fetch recent tweets using the new API wrapper
        const tweets = opts.tweets || await getUserTweets(username, 10);

        if (!tweets || tweets.length === 0) {
            logger.debug(`[TwitterFeed] No tweets found for @${username}`);
            return 0;
        }

        // Filter tweets based on feed settings
        const filteredTweets = filterTweets(tweets, feed);

        // New tweets after last_tweet_id, oldest first, minus any the ledger says this channel already has
        // (a restart, or two checks racing). See selectNewTweets.
        const known = await knownIds('twitter', feed.channel_id, filteredTweets.map(t => t.id));
        const newTweets = selectNewTweets(filteredTweets, feed.last_tweet_id, known);

        if (newTweets.length === 0) return 0;

        // Get profile avatar (cached)
        const avatar = await getCachedAvatar(username);

        // Get Discord channel
        const guild = client.guilds.cache.get(feed.guild_id);
        if (!guild) {
            logger.warn(`[TwitterFeed] Guild ${feed.guild_id} not found`);
            return 0;
        }

        // Threads too (an archived one is reopened first): see core/feed-target.js.
        const { channel, problem } = await resolveFeedTarget(client, feed.channel_id, { guildId: feed.guild_id });
        if (!channel) {
            logger.warn(`[TwitterFeed] Feed ${feed.id} in ${guild.name}: ${problem}`);
            return 0;
        }
        const pingIssue = pingProblem(guild, channel, feed.ping_role_id);
        if (pingIssue) logger.warn(`[TwitterFeed] Feed ${feed.id}: ${pingIssue}`);

        // Post new tweets oldest first. The cursor only moves past tweets that went out (or were already in
        // the channel): a failed send stops here, so that tweet and the ones after it are retried next check.
        let lastSuccessId = null;
        let successCount = 0;
        let failCount = 0;
        for (const tweet of newTweets) {
            const claim = await claimPost({
                platform: 'twitter', sourceId: tweet.id, channelId: feed.channel_id, guildId: feed.guild_id, feedId: feed.id,
                contentHash: tweet.is_retweet ? null : contentHash(tweet.text),
                publishedAt: tweet.is_retweet ? null : (twitterIdToMs(tweet.id) || tweet.created_at), detectedAt, path,
            });
            if (!claim.ok) {
                logger.info(`[TwitterFeed] Not posting ${tweet.id} for @${username} in #${channel.name}: ${claim.reason}`);
                lastSuccessId = tweet.id;
                continue;
            }
            try {
                const sent = await postTweetEmbed(channel, tweet, feed, avatar);
                await markSent(claim.ref, { messageId: sent?.id });
                lastSuccessId = tweet.id;
                successCount++;
                // Small gap between posts so a burst reads in order
                if (newTweets.length > 1) await new Promise(resolve => setTimeout(resolve, 250));
            } catch (postError) {
                failCount++;
                await releaseClaim(claim.ref);
                logger.error(`[TwitterFeed] Error posting tweet ${tweet.id} for @${username} in #${channel.name}:`, postError);
                break;
            }
        }

        // Only advance the high-water mark past what went out. If the first post failed (e.g. invalid emoji,
        // channel perms), leave last_tweet_id alone so the next cycle retries.
        if (lastSuccessId) {
            await pool.execute(
                'UPDATE twitter_feeds SET last_tweet_id = ? WHERE id = ?',
                [lastSuccessId, feed.id]
            );
        }

        if (failCount > 0) {
            logger.warn(`[TwitterFeed] @${username} → #${channel.name}: ${successCount} posted, ${failCount} failed (last_tweet_id ${lastSuccessId ? 'advanced to ' + lastSuccessId : 'left unchanged for retry'})`);
        } else if (successCount) {
            logger.info(`[TwitterFeed] Posted ${successCount} new tweet(s) from @${username} to #${channel.name}`);
        }
        return successCount;

    } catch (error) {
        logger.warn(`[TwitterFeed] Failed to process feed for @${feed.twitter_username}:`, error.message);
        return 0;
    }
}

/**
 * Filter tweets based on feed settings
 */
export function filterTweets(tweets, feed) {
    return tweets.filter(tweet => {
        // Filter retweets (default: filter out)
        if (feed.filter_retweets && tweet.is_retweet) {
            return false;
        }

        // Filter replies (default: filter out)
        if (feed.filter_replies && tweet.is_reply) {
            return false;
        }

        // Media only filter
        if (feed.filter_media_only && (!tweet.media || tweet.media.length === 0)) {
            return false;
        }

        return true;
    });
}

/**
 * The messages for one tweet: the post, and `more`, its other pictures, or null. Also what the feeds page shows
 * (core/post-previews/feeds.js).
 */
export function tweetPost(tweet, feed, avatar) {
    // Build the embed
    const embed = new EmbedBuilder()
        .setColor('#1DA1F2') // Twitter Blue
        .setAuthor({
            name: `${tweet.author?.name || feed.twitter_username} (@${tweet.author?.username || feed.twitter_username})`,
            iconURL: avatar || tweet.author?.avatar || 'https://abs.twimg.com/icons/apple-touch-icon-192x192.png',
            url: `https://twitter.com/${tweet.author?.username || feed.twitter_username}`
        })
        .setDescription(truncateText(tweet.text, 4096))
        .setTimestamp(new Date(tweet.created_at));

    // Add images if enabled (up to 4)
    if (feed.include_images !== 0 && tweet.media && tweet.media.length > 0) {
        const images = tweet.media.filter(m => m.type === 'image' || m.type === 'photo');
        if (images.length > 0) {
            // Set the first image as the main embed image
            embed.setImage(images[0].url);
        }
    }

    // Add engagement metrics if available
    if (tweet.metrics && (tweet.metrics.likes > 0 || tweet.metrics.retweets > 0)) {
        const metricsText = [];
        if (tweet.metrics.likes > 0) metricsText.push(`${formatNumber(tweet.metrics.likes)} Likes`);
        if (tweet.metrics.retweets > 0) metricsText.push(`${formatNumber(tweet.metrics.retweets)} RTs`);
        if (tweet.metrics.replies > 0) metricsText.push(`${formatNumber(tweet.metrics.replies)} Replies`);

        if (metricsText.length > 0) {
            embed.setFooter({
                text: metricsText.join(' | '),
                iconURL: 'https://abs.twimg.com/icons/apple-touch-icon-192x192.png'
            });
        }
    }

    // Build "View on Twitter" button
    const tweetUrl = tweet.url || `https://twitter.com/${tweet.author?.username || feed.twitter_username}/status/${tweet.id}`;

    const row = new ActionRowBuilder()
        .addComponents(
            new ButtonBuilder()
                .setLabel('View on X')
                .setStyle(ButtonStyle.Link)
                .setURL(tweetUrl)
                .setEmoji('🐦')
        );

    // Message content: the feed's custom message with its variables filled, and the ping role in
    // front. Neither set: no content and default mentions, as before.
    const { content, allowedMentions } = buildFeedContent({
        template: feed.custom_message,
        pingRoleId: feed.ping_role_id,
        vars: {
            username: tweet.author?.username || feed.twitter_username,
            name: tweet.author?.name || feed.twitter_username,
            url: tweetUrl,
        },
    });

    // The pictures after the first (2-4) follow in a message of their own. Link embeds share the same URL to group them.
    const others = feed.include_images !== 0 && tweet.media && tweet.media.length > 1
        ? tweet.media.filter(m => m.type === 'image' || m.type === 'photo').slice(1, 4) : [];
    return {
        tweetUrl,
        post: { content: content ?? null, allowedMentions, embeds: [embed], components: [row] },
        more: others.length ? { embeds: others.map(img => new EmbedBuilder().setURL(tweetUrl).setImage(img.url)) } : null,
    };
}

/**
 * Post a tweet embed to Discord
 */
async function postTweetEmbed(channel, tweet, feed, avatar) {
    const { tweetUrl, post, more } = tweetPost(tweet, feed, avatar);
    const sent = await channel.send(post);
    announceSocialPost({ kind: 'x', handle: feed.twitter_username, name: tweet.author?.name || feed.twitter_username, url: tweetUrl });
    // The main post is already out, so a failure here must not make the caller retry (and double) it.
    if (more) {
        await channel.send(more).catch(err =>
            logger.warn(`[TwitterFeed] Extra images for ${tweet.id} not sent: ${err.message}`));
    }
    return sent;
}

/**
 * Get cached avatar for a user
 */
export async function getCachedAvatar(username) {
    const cached = avatarCache.get(username);
    if (cached && Date.now() - cached.timestamp < AVATAR_CACHE_DURATION) {
        return cached.avatar;
    }

    try {
        const profile = await getUserProfile(username);
        const avatar = profile?.avatar || null;
        avatarCache.set(username, { avatar, timestamp: Date.now() });
        return avatar;
    } catch (error) {
        return null;
    }
}

/**
 * Truncate text to a maximum length
 */
function truncateText(text, maxLength) {
    if (!text) return '';
    if (text.length <= maxLength) return text;
    return text.substring(0, maxLength - 3) + '...';
}

/**
 * Format large numbers (1000 -> 1K, 1000000 -> 1M)
 */
function formatNumber(num) {
    if (num >= 1000000) {
        return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
    }
    if (num >= 1000) {
        return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
    }
    return num.toString();
}

/**
 * What somebody typed for an X account (a name, @name or a link to the profile) as the bare name, or null when it cannot
 * be one. X allows 15 letters, digits and underscores; a few old accounts have a longer name.
 */
export function xNameFrom(input) {
    const s = String(input ?? '').trim();
    const link = s.match(/^(?:https?:\/\/)?(?:www\.|mobile\.)?(?:x|twitter)\.com\/@?([^/?#]*)/i);
    const name = link ? link[1] : s.replace(/^@/, '');
    return /^\w{1,20}$/.test(name) ? name : null;
}

/**
 * Ask X's free reader for an account before a feed is saved: { name, found }, with the name as X spells it. A miss is no
 * proof: on a bad day the reader answers "not found" for most real accounts (7 of 8 tries on 2026-12-29). So nobody is
 * refused for it; whoever adds the feed is told to check the spelling, and the feed list shows what comes of it.
 */
export async function lookUpXAccount(name, { check = validateUser, tries = 4, pauseMs = 400 } = {}) {
    for (let i = 0; i < tries; i++) {
        if (i) await new Promise(r => setTimeout(r, pauseMs));
        const hit = await check(name).catch(() => null);
        if (hit?.valid) return { name: xNameFrom(hit.username) || name, found: true };
    }
    return { name, found: false };
}
export const X_NAME_HELP = 'That is not an X username. Use the name after the @: up to 15 letters, numbers and underscores.';
export const xNotFoundNote = (name) => `X did not confirm that @${name} exists, so check the spelling. The list shows when it posts.`;

/**
 * Add a new Twitter feed
 */
async function addTwitterFeed(guildId, channelId, username, options = {}) {
    const cleanUsername = username.replace(/^@/, '').toLowerCase();

    const [existing] = await pool.execute(
        'SELECT id FROM twitter_feeds WHERE guild_id = ? AND twitter_username = ?',
        [guildId, cleanUsername]
    );

    if (existing.length > 0) {
        throw new Error(`Already tracking @${cleanUsername} in this server`);
    }

    await pool.execute(
        `INSERT INTO twitter_feeds
         (guild_id, channel_id, twitter_username, filter_retweets, filter_replies, filter_media_only, include_images, custom_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            guildId,
            channelId,
            cleanUsername,
            options.filterRetweets ?? 1,
            options.filterReplies ?? 1,
            options.mediaOnly ?? 0,
            options.includeImages ?? 1,
            options.customMessage || null
        ]
    );

    return { username: cleanUsername, channelId };
}

/**
 * Remove a Twitter feed
 */
async function removeTwitterFeed(guildId, username) {
    const cleanUsername = username.replace(/^@/, '').toLowerCase();

    const [result] = await pool.execute(
        'DELETE FROM twitter_feeds WHERE guild_id = ? AND twitter_username = ?',
        [guildId, cleanUsername]
    );

    return result.affectedRows > 0;
}

/**
 * Get all Twitter feeds for a guild
 */
async function getTwitterFeeds(guildId) {
    const [feeds] = await pool.execute(
        'SELECT * FROM twitter_feeds WHERE guild_id = ?',
        [guildId]
    );
    return feeds;
}

/**
 * Update a Twitter feed's settings
 */
async function updateTwitterFeed(guildId, username, options) {
    const cleanUsername = username.replace(/^@/, '').toLowerCase();

    const updates = [];
    const values = [];

    if (options.channelId !== undefined) {
        updates.push('channel_id = ?');
        values.push(options.channelId);
    }
    if (options.filterRetweets !== undefined) {
        updates.push('filter_retweets = ?');
        values.push(options.filterRetweets ? 1 : 0);
    }
    if (options.filterReplies !== undefined) {
        updates.push('filter_replies = ?');
        values.push(options.filterReplies ? 1 : 0);
    }
    if (options.mediaOnly !== undefined) {
        updates.push('filter_media_only = ?');
        values.push(options.mediaOnly ? 1 : 0);
    }
    if (options.includeImages !== undefined) {
        updates.push('include_images = ?');
        values.push(options.includeImages ? 1 : 0);
    }
    if (options.customMessage !== undefined) {
        updates.push('custom_message = ?');
        values.push(options.customMessage || null);
    }

    if (updates.length === 0) {
        throw new Error('No options to update');
    }

    values.push(guildId, cleanUsername);

    const [result] = await pool.execute(
        `UPDATE twitter_feeds SET ${updates.join(', ')} WHERE guild_id = ? AND twitter_username = ?`,
        values
    );

    return result.affectedRows > 0;
}

export {
    checkTwitterFeeds,
    pollTwitterAccount,
    processTwitterFeed,
    addTwitterFeed,
    removeTwitterFeed,
    getTwitterFeeds,
    updateTwitterFeed
};
