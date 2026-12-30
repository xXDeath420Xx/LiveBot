// Bluesky post watcher — mirrors twitter-feed.js shape.
// Each row in `bluesky_feeds` gets polled; new posts (newer than last_post_uri) get embedded into the bound channel.
// Since 2026-11-21 new posts are pushed by the Jetstream socket (core/feeds/bluesky-jetstream.js ->
// checkBlueskyFeedsForDid) within seconds; the poll stays as the catch-up path. Posts are deduped per channel
// through the feed ledger (core/feeds/latency-ledger.js), so a push and a poll never double a post.
import { EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { getAuthorFeedDetailed, getProfile, normalizeActor, postUrlFor, didFromUri } from '../utils/platforms/bluesky.js';
import { claimPost, markSent, releaseClaim, knownIds, contentHash, tidToMs, toMs } from './feeds/latency-ledger.js';
import { reportOk, reportFail } from './feeds/feed-health.js';
import { buildFeedContent } from './feed-message.js';
import { resolveFeedTarget, pingProblem } from './feed-target.js';
import { pollsGuild } from './guild-presence-logic.js';
import { announceSocialPost } from './stream-bot/channel-basics/social-chat.js';   // wave A: new posts in stream chat

const BLUESKY_COLOR = 0x0085FF;
const MAX_NEW_PER_TICK = 3; // don't flood a channel when a feed has accumulated many

export async function checkBlueskyFeeds(client) {
    let feeds;
    try {
        [feeds] = await pool.execute('SELECT * FROM bluesky_feeds');
    } catch (e) {
        if (e.code === 'ER_NO_SUCH_TABLE') return; // table not created yet
        throw e;
    }
    // Only the feeds of servers this bot serves (H-315): every bot used to fetch every feed.
    feeds = feeds.filter(f => pollsGuild(client, f.guild_id, global.botManager));
    if (!feeds.length) return;
    logger.debug(`[BlueskyFeed] Checking ${feeds.length} Bluesky feeds…`);

    for (let i = 0; i < feeds.length; i += 3) {
        const batch = feeds.slice(i, i + 3);
        await Promise.all(batch.map(f => processFeed(f, client).catch(err => {
            logger.error(`[BlueskyFeed] feed ${f.id} (${f.bluesky_handle}) failed: ${err.message}`);
        })));
    }
}

/** The bot client that serves a server's feeds, or null (same rule as the poll: pollsGuild). */
function feedClientFor(guildId) {
    const bm = global.botManager;
    if (!bm?.clients) return null;
    for (const c of (bm.allClientValues?.() || bm.clients.values())) if (pollsGuild(c, guildId, bm)) return c;
    return null;
}

/**
 * Push path (core/feeds/bluesky-jetstream.js): `did` just posted `uri`. Runs every feed that follows that
 * account at once, through the bot that serves each feed's server. The AppView can lag the firehose by a
 * second or two, so a post that is not in the author feed yet is waited for (a few short retries).
 * @returns {Promise<number>} posts sent
 */
export async function checkBlueskyFeedsForDid(did, { uri = null, detectedAt = Date.now(), path = 'push' } = {}) {
    const [rows] = await pool.execute('SELECT * FROM bluesky_feeds');
    const feeds = rows.filter(f => feedDid(f) === did);
    let sent = 0;
    for (const feed of feeds) {
        const client = feedClientFor(feed.guild_id);
        if (!client) continue;
        try { sent += await processFeed(feed, client, { expectUri: uri, detectedAt, path }); }
        catch (err) { logger.error(`[BlueskyFeed] push for feed ${feed.id} failed: ${err.message}`); }
    }
    return sent;
}

/** The account DID a feed follows: from its cursor URI, or from the handle once resolved (cached). */
const didCache = new Map(); // handle -> { did, at }
export function feedDid(feed) {
    const fromUri = didFromUri(feed.last_post_uri);
    if (fromUri) return fromUri;
    const h = normalizeActor(feed.bluesky_handle);
    if (h?.startsWith('did:')) return h;
    return didCache.get(String(h).toLowerCase())?.did || null;
}

/** Resolve the DIDs of feeds that have no cursor yet (new feeds), so the Jetstream filter includes them. */
export async function resolveFeedDids(feeds) {
    for (const f of feeds) {
        if (feedDid(f)) continue;
        const h = String(normalizeActor(f.bluesky_handle) || '').toLowerCase();
        const cached = didCache.get(h);
        if (!h || (cached && Date.now() - cached.at < 6 * 3600_000)) continue;
        const profile = await getProfile(h).catch(() => null);
        didCache.set(h, { did: profile?.did || null, at: Date.now() });
    }
    return [...new Set(feeds.map(feedDid).filter(Boolean))];
}

const isRepost = (item) => !!item?.reason?.$type?.includes('Repost');
const itemTime = (item) => tidToMs(String(item?.post?.uri || '').split('/').pop()) || toMs(item?.post?.record?.createdAt);

/**
 * Which feed items (newest first) are new, oldest first. Pure.
 *  - Normally everything above last_post_uri.
 *  - last_post_uri not in the page (deleted post, or more than a page arrived): original posts whose record
 *    key time is newer than the cursor's; reposts are skipped then (their record key is the ORIGINAL post's).
 *  - No cursor yet (a new feed): only the newest post, so adding a feed does not post a page of history.
 * `known` holds URIs the ledger already has for this channel.
 */
export function selectNewPosts(items, lastUri, { filterReposts = true, known = new Set() } = {}) {
    const list = items.filter(i => i?.post?.uri && !(filterReposts && isRepost(i)));
    let fresh;
    if (!lastUri) fresh = list.slice(0, 1);
    else {
        const idx = items.findIndex(i => i?.post?.uri === lastUri);
        if (idx >= 0) {
            const above = new Set(items.slice(0, idx));
            fresh = list.filter(i => above.has(i));
        } else {
            const last = tidToMs(String(lastUri).split('/').pop());
            fresh = last ? list.filter(i => !isRepost(i) && (itemTime(i) || 0) > last) : [];
        }
    }
    return fresh.filter(i => !known.has(i.post.uri)).reverse();
}

const pause = (ms) => new Promise(r => setTimeout(r, ms));

/** The message for one post; also what the feeds page shows (core/post-previews/feeds.js). */
export function blueskyPost(item, feed, handle) {
    // Custom message with its variables filled, ping role in front. Neither set: no content.
    const author = item.post?.author;
    const { content, allowedMentions } = buildFeedContent({
        template: feed.custom_message,
        pingRoleId: feed.ping_role_id,
        vars: {
            handle: `@${author?.handle || handle}`,
            name: author?.displayName || author?.handle || handle,
            url: postUrlFor(item) || '',
        },
    });
    return { content, allowedMentions, embeds: [buildEmbed(item)] };
}

async function processFeed(feed, client, { expectUri = null, detectedAt = Date.now(), path = 'poll' } = {}) {
    const handle = normalizeActor(feed.bluesky_handle);
    if (!handle) return 0;

    const filter = feed.filter_replies ? 'posts_no_replies' : 'posts_with_replies';
    let res = await getAuthorFeedDetailed(handle, { limit: 10, filter });
    // Push: the post may not be indexed by the AppView yet. Wait for it briefly (it usually appears in 1-2 s).
    for (let i = 1; expectUri && res.ok && !res.feed.some(it => it.post?.uri === expectUri || it.reason?.uri === expectUri) && i <= 4; i++) {
        await pause(750 * i);
        res = await getAuthorFeedDetailed(handle, { limit: 10, filter });
    }
    // 400 and 404 are about this account (deleted, suspended, or its handle changed); anything else is Bluesky itself.
    const account = [`bluesky:${handle.toLowerCase()}`, { platform: 'bluesky', label: `Bluesky @${handle}` }];
    if (res.ok || [400, 404].includes(res.status)) reportOk('bluesky:appview', { platform: 'bluesky', label: 'Bluesky AppView (author feeds)' });
    else reportFail('bluesky:appview', `getAuthorFeed ${res.status}`, { platform: 'bluesky', label: 'Bluesky AppView (author feeds)' });
    if (res.ok) reportOk(...account);
    else if ([400, 404].includes(res.status)) reportFail(account[0], `account not found (${res.status})`, account[1]);
    const items = res.feed;
    if (!items.length) return 0;

    const known = await knownIds('bluesky', feed.channel_id, items.map(i => i.post?.uri).filter(Boolean));
    // Oldest first, at most MAX_NEW_PER_TICK now; the cursor stops at the last one sent, so the rest go next time.
    const toPost = selectNewPosts(items, feed.last_post_uri, { filterReposts: !!feed.filter_reposts, known }).slice(0, MAX_NEW_PER_TICK);
    if (!toPost.length) return 0;

    const channel = await resolveChannel(client, feed.channel_id, feed.guild_id);
    if (!channel) {
        logger.warn(`[BlueskyFeed] channel ${feed.channel_id} not resolvable (feed id ${feed.id})`);
        return 0;
    }
    const pingIssue = pingProblem(channel.guild, channel, feed.ping_role_id);
    if (pingIssue) logger.warn(`[BlueskyFeed] Feed ${feed.id}: ${pingIssue}`);

    let cursor = null;
    let sentCount = 0;
    for (const item of toPost) {
        const uri = item.post.uri;
        const claim = await claimPost({
            platform: 'bluesky', sourceId: uri, channelId: feed.channel_id, guildId: feed.guild_id, feedId: feed.id,
            contentHash: isRepost(item) ? null : contentHash(item.post?.record?.text),
            publishedAt: isRepost(item) ? null : itemTime(item), detectedAt, path,
        });
        if (!claim.ok) {
            logger.info(`[BlueskyFeed] Not posting ${uri} in feed ${feed.id}: ${claim.reason}`);
            cursor = uri;
            continue;
        }
        try {
            const author = item.post?.author;
            const msg = await channel.send(blueskyPost(item, feed, handle));
            await markSent(claim.ref, { messageId: msg?.id });
            if (!isRepost(item)) announceSocialPost({ kind: 'bluesky', handle: author?.handle || handle, name: author?.displayName || author?.handle || handle, url: postUrlFor(item) || '' });
            cursor = uri;
            sentCount++;
        } catch (err) {
            await releaseClaim(claim.ref);
            logger.error(`[BlueskyFeed] send failed for ${feed.id}: ${err.message}`);
            break; // the cursor stays before this post, so it is retried next check
        }
    }

    // Advance the cursor to the newest post that went out (or was already in the channel).
    if (cursor) {
        await pool.execute(
            'UPDATE bluesky_feeds SET last_post_uri = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [cursor, feed.id]
        );
    }
    return sentCount;
}

function buildEmbed(item) {
    const post = item.post;
    const author = post?.author;
    const record = post?.record;
    const text = record?.text || '';
    const createdAt = record?.createdAt ? new Date(record.createdAt) : new Date();

    const embed = new EmbedBuilder()
        .setColor(BLUESKY_COLOR)
        .setURL(postUrlFor(item) || undefined)
        .setAuthor({
            name: `${author?.displayName || author?.handle || 'Bluesky'} (@${author?.handle || '?'})`,
            iconURL: author?.avatar || undefined,
            url: author?.handle ? `https://bsky.app/profile/${author.handle}` : undefined,
        })
        .setDescription(text || '*[no text]*')
        .setTimestamp(createdAt)
        .setFooter({ text: 'Bluesky' });

    // First image, if present
    const imgs = post?.embed?.images || post?.embed?.media?.images;
    if (Array.isArray(imgs) && imgs.length > 0) {
        const first = imgs[0];
        if (first.fullsize) embed.setImage(first.fullsize);
        else if (first.thumb) embed.setImage(first.thumb);
    }

    return embed;
}

/**
 * The feed's channel, from any bot client, but only when it belongs to the feed's own server: the
 * add routes take a channel id from the form, so a channel of another server is never posted to.
 */
export async function resolveChannel(client, channelId, guildId) {
    // This bot first, then any other bot client that has the server (main bot and custom bots).
    // core/feed-target.js fetches through the API when the cache misses (threads) and reopens an
    // archived thread before the post.
    const first = await resolveFeedTarget(client, channelId, { guildId });
    if (first.channel) return first.channel;
    if (global.botManager?.clients) {
        for (const [, c] of global.botManager.allClientEntries()) {
            if (c === client || (guildId && !c.guilds?.cache?.has?.(guildId))) continue;
            const { channel } = await resolveFeedTarget(c, channelId, { guildId });
            if (channel) return channel;
        }
    }
    return null;
}

export { getProfile };
