import { EmbedBuilder } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { themeColor } from './guild-theme.js';
import { logFeatureEvent } from './feature-log.js';
import { latestUploads, classifyUploads } from '../utils/platforms/youtube-uploads.js';
import { buildFeedContent } from './feed-message.js';
import { resolveFeedTarget, pingProblem } from './feed-target.js';
import { pollsGuild } from './guild-presence-logic.js';
import { resolveYouTubeChannelId } from '../utils/platforms/youtube-resolve.js';
import { claimPost, markSent, releaseClaim, markSkipped } from './feeds/latency-ledger.js';
import { reportOk, reportFail } from './feeds/feed-health.js';
import { announceSocialPost } from './stream-bot/channel-basics/social-chat.js';   // wave A: new posts in stream chat

// Uploads remembered per feed, so a re-ordered or re-listed video is not posted twice.
const SEEN_KEEP = 60;
// New uploads posted per check at most; anything beyond waits for the next check.
const MAX_NEW_PER_CHECK = 3;
// Older than this is not news: when a creator deletes videos, older ones move up into the list of ten and look new.
const MAX_AGE_MS = 2 * 86_400_000;

const UC_ID = /^UC[A-Za-z0-9_-]{22}$/;
const REPAIR_PER_RUN = 5;
const REPAIR_RETRY_HOURS = 6;
let repairing = null;

/**
 * H-669: a feed saved as a link, @handle or name (older add paths stored the text as typed) is never
 * polled, because the checker only reads UC… ids. Resolve such rows to their id. When the same YouTube
 * channel is already followed into the same Discord channel, the broken duplicate is removed. A row that
 * cannot be resolved records why and is retried after REPAIR_RETRY_HOURS. Shared by every bot client in
 * the process, so it runs once at a time. `deps` is for tests.
 * @returns {Promise<{fixed: number, removed: number, failed: number}>}
 */
export async function repairFeedChannelIds(deps = {}) {
  const db = deps.db || pool;
  const resolve = deps.resolve || resolveYouTubeChannelId;
  const out = { fixed: 0, removed: 0, failed: 0 };
  const [rows] = await db.execute(
    `SELECT id, youtube_channel_id FROM youtube_feeds
      WHERE youtube_channel_id NOT REGEXP '^UC[A-Za-z0-9_-]{22}$'
        AND (suspended_until IS NULL OR suspended_until < NOW())
      ORDER BY id LIMIT ${REPAIR_PER_RUN}`
  );
  for (const row of rows) {
    let channelId;
    try {
      ({ channelId } = await resolve(row.youtube_channel_id));
      if (!UC_ID.test(String(channelId || ''))) throw new Error('No channel id found.');
    } catch (err) {
      out.failed++;
      await db.execute(
        `UPDATE youtube_feeds SET last_error = ?, failed_count = failed_count + 1,
                suspended_until = DATE_ADD(NOW(), INTERVAL ${REPAIR_RETRY_HOURS} HOUR) WHERE id = ?`,
        [`Could not find this YouTube channel: ${String(err.message).slice(0, 200)}`, row.id]
      );
      continue;
    }
    try {
      await db.execute('UPDATE youtube_feeds SET youtube_channel_id = ?, failed_count = 0, last_error = NULL WHERE id = ?', [channelId, row.id]);
      out.fixed++;
      logger.info(`[YouTubeFeed] Feed ${row.id}: "${row.youtube_channel_id}" resolved to ${channelId}`);
    } catch (err) {
      if (err.code !== 'ER_DUP_ENTRY') throw err;
      await db.execute('DELETE FROM youtube_feeds WHERE id = ?', [row.id]);
      out.removed++;
      logger.info(`[YouTubeFeed] Feed ${row.id}: "${row.youtube_channel_id}" is ${channelId}, already followed there; removed the duplicate`);
    }
  }
  return out;
}

/**
 * Check all YouTube feeds and post new content
 */
async function checkYouTubeFeeds(client) {
  try {
    // Fix rows saved as a link or @handle first, so they are polled in this same check (H-669).
    repairing ||= repairFeedChannelIds()
      .catch(err => logger.warn(`[YouTubeFeed] Channel id repair failed: ${err.message}`))
      .finally(() => { repairing = null; });
    await repairing;
    // Skip feeds that have been suspended due to repeated failures (circuit
    // breaker). Without this, malformed channel IDs spam the logs forever —
    // 671 warnings in ~hour before this fix.
    const [feeds] = await pool.execute(
      `SELECT * FROM youtube_feeds
       WHERE (suspended_until IS NULL OR suspended_until < NOW())
         AND youtube_channel_id REGEXP '^UC[A-Za-z0-9_-]{22}$'`
    );
    // Every bot client runs this check; each handles only the servers it is in. Fetching first and checking
    // the guild after meant every feed was downloaded once per bot (about 45 times a cycle).
    // One bot per server (H-315: core/guild-presence-logic.js pollsGuild).
    const mine = feeds.filter(feed => pollsGuild(client, feed.guild_id, global.botManager));
    for (const feed of mine) {
      await processYouTubeFeed(feed, client);
    }
  } catch (error) {
    logger.error('[YouTubeFeed] Error checking YouTube feeds:', error);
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
 * Push path (core/feeds/youtube-websub.js): YouTube's hub says `channelId` published or edited a video.
 * Runs every feed of that channel now, through the bot that serves each feed's server. What is new is still
 * decided by the feed's seen ids, so an edited old video posts nothing.
 */
export async function checkYouTubeFeedsForChannel(channelId, opts = {}) {
  const [feeds] = await pool.execute(
    `SELECT * FROM youtube_feeds WHERE youtube_channel_id = ? AND (suspended_until IS NULL OR suspended_until < NOW())`,
    [channelId]
  );
  let n = 0;
  for (const feed of feeds) {
    const client = feedClientFor(feed.guild_id);
    if (!client) continue;
    await processYouTubeFeed(feed, client, opts);
    n++;
  }
  return n;
}

/**
 * Pure: a pushed video the uploads list does not show yet (the Data API can lag the hub by a minute) is put in
 * front of it, when it was published in the last 6 hours (an edit of an old video is not a new upload).
 */
export function withPushedUpload(uploads, pushed, now = Date.now()) {
  if (!pushed?.videoId || uploads.some(u => u.id === pushed.videoId)) return uploads;
  const published = Date.parse(pushed.published || '');
  if (!Number.isFinite(published) || now - published > 6 * 3600_000) return uploads;
  return [{
    id: pushed.videoId,
    title: pushed.title || 'New video',
    url: pushed.url || `https://www.youtube.com/watch?v=${pushed.videoId}`,
    thumbnail: `https://i.ytimg.com/vi/${pushed.videoId}/hqdefault.jpg`,
    published: pushed.published,
    description: '',
    short: /\/shorts\//.test(pushed.url || ''),
  }, ...uploads];
}

const parseSeen = raw => {
  if (!raw) return null;
  try { const ids = JSON.parse(raw); return Array.isArray(ids) ? ids : null; } catch { return null; }
};

/** The message for one upload; also what the feeds page shows (core/post-previews/feeds.js). */
export function uploadPost(feed, video, { channelName, isShort }) {
  // Opt-in pings: ping_role_id is NULL by default (no ping, just embed). When set, ping that one
  // role and nothing else, or @everyone when it is the literal 'everyone' (as subscriptions do in
  // utils/announcer.js). allowed_mentions only ever lets through the ping that was chosen.
  const pingRoleId = feed.ping_role_id || null;
  const everyone = pingRoleId === 'everyone';
  const mention = everyone ? '@everyone' : pingRoleId ? `<@&${pingRoleId}>` : null;
  const typeWord = isShort ? 'Short' : 'video';
  const embed = new EmbedBuilder()
    .setColor(themeColor(feed.guild_id, 'danger'))
    .setTitle(String(video.title).slice(0, 256))
    .setURL(video.url)
    .setAuthor({
      name: `${channelName} just uploaded a new ${typeWord}!`,
      iconURL: 'https://i.imgur.com/k2EXDBl.png'
    })
    .setImage(video.thumbnail);
  if (video.description) embed.setDescription(video.description.length > 250 ? `${video.description.substring(0, 250)}...` : video.description);
  if (video.published) embed.setTimestamp(new Date(video.published));

  let content = mention
    ? `${mention} a new ${typeWord} from **${channelName}** is out!`
    : `A new ${typeWord} from **${channelName}** is out!`;
  let allowedMentions = everyone ? { parse: ['everyone'] } : pingRoleId ? { parse: [], roles: [pingRoleId] } : { parse: [] };
  // A custom message replaces the default line; the ping (if any) still goes in front.
  if (feed.custom_message && String(feed.custom_message).trim()) {
    const built = buildFeedContent({
      template: feed.custom_message,
      pingRoleId,
      vars: { channel: channelName, title: video.title, type: typeWord, url: video.url },
    });
    content = built.content;
    allowedMentions = built.allowedMentions || { parse: [] };
  }
  return { content, embeds: [embed], allowedMentions };
}

/**
 * Process a single YouTube feed
 */
async function processYouTubeFeed(feed, client, { path = 'poll', detectedAt = Date.now(), pushed = null } = {}) {
  try {
    const got = await latestUploads(feed.youtube_channel_id);
    const { channelName: sourceName, source } = got;
    const uploads = withPushedUpload(got.uploads, pushed);
    reportOk(`youtube:${feed.youtube_channel_id}`, { platform: 'youtube', label: `YouTube ${feed.channel_name || feed.youtube_channel_id}` });
    if (!uploads.length) return;

    const seen = parseSeen(feed.seen_video_ids);
    if (!seen) {
      // First check of this feed (or the first since the switch to tracking seen ids): remember what is already
      // there and post nothing, so turning a feed on never posts the channel's back catalogue.
      await pool.execute(
        'UPDATE youtube_feeds SET seen_video_ids = ?, last_video_id = ?, failed_count = 0, last_error = NULL WHERE id = ?',
        [JSON.stringify(uploads.map(u => u.id).slice(0, SEEN_KEEP)), uploads[0].id, feed.id]
      );
      logger.info(`[YouTubeFeed] Feed ${feed.id} (${feed.channel_name || feed.youtube_channel_id}) baselined from ${source} with ${uploads.length} uploads`);
      return;
    }

    const known = new Set(seen);
    // uploads are newest-first; post the oldest new one first so the channel reads in order.
    const tooOld = u => detectedAt - Date.parse(u.published) > MAX_AGE_MS; // false for one without a date
    const fresh = uploads.filter(u => !known.has(u.id) && !tooOld(u)).slice(0, MAX_NEW_PER_CHECK).reverse();
    if (!fresh.length) {
      // Successful fetch but nothing new — still reset failure counter so
      // a temporary blip doesn't trip the circuit breaker.
      if (feed.failed_count > 0) {
        await pool.execute('UPDATE youtube_feeds SET failed_count = 0, last_error = NULL WHERE id = ?', [feed.id]);
      }
      return;
    }

    const guild = client.guilds.cache.get(feed.guild_id);
    if (!guild) return;
    // Threads too (an archived one is reopened first): see core/feed-target.js.
    const { channel, problem } = await resolveFeedTarget(client, feed.discord_channel_id, { guildId: feed.guild_id });
    if (!channel) {
      logger.warn(`[YouTubeFeed] Feed ${feed.id}: ${problem}`);
      return;
    }
    const pingIssue = pingProblem(guild, channel, feed.ping_role_id);
    if (pingIssue) logger.warn(`[YouTubeFeed] Feed ${feed.id}: ${pingIssue}`);

    // Update the channel name in the database if it's not set
    let channelName = feed.channel_name;
    if (!channelName && sourceName) {
      channelName = sourceName;
      await pool.execute('UPDATE youtube_feeds SET channel_name = ? WHERE id = ?', [channelName, feed.id]);
    }
    channelName ||= 'This channel';

    // Type toggles (include_videos / include_shorts / include_live; a missing column counts as on).
    // Uploads are only classified when a toggle is off, so a feed with all three on makes no extra
    // requests and posts exactly as before. Skipped uploads are still remembered as seen below.
    const wantVideos = feed.include_videos !== 0;
    const wantShorts = feed.include_shorts !== 0;
    const wantLive = feed.include_live !== 0;
    const kinds = (wantVideos && wantShorts && wantLive) ? null : await classifyUploads(fresh);

    const posted = [];
    const skipped = [];
    const failed = new Set();
    for (const video of fresh) {
      if (failed.size) { failed.add(video.id); continue; } // after a failed send, the rest wait for the next check
      const kind = kinds?.get(video.id);
      const isShort = kind ? kind.short : !!video.short;
      // Claimed in the feed ledger first, so a push and a poll (or a restart mid-check) never post it twice.
      const claim = await claimPost({
        platform: 'youtube', sourceId: video.id, channelId: feed.discord_channel_id, guildId: feed.guild_id, feedId: feed.id,
        publishedAt: video.published || null, detectedAt, path,
      });
      if (!claim.ok) { skipped.push(video.id); continue; }
      if (kinds) {
        const allowed = isShort ? wantShorts : kind?.live ? wantLive : wantVideos;
        if (!allowed) { skipped.push(video.id); await markSkipped(claim.ref, 'type filter'); continue; }
      }
      let msg;
      try {
        msg = await channel.send(uploadPost(feed, video, { channelName, isShort }));
      } catch (sendErr) {
        await releaseClaim(claim.ref);
        failed.add(video.id);
        logger.warn(`[YouTubeFeed] Feed ${feed.id}: sending ${video.id} failed, retried next check: ${sendErr.message}`);
        continue;
      }
      await markSent(claim.ref, { messageId: msg?.id });
      posted.push(video.id);
      for (const handle of [feed.youtube_channel_id, channelName]) announceSocialPost({ kind: 'youtube', handle, name: channelName, url: video.url, title: video.title });
    }
    if (skipped.length) logger.info(`[YouTubeFeed] Feed ${feed.id} skipped ${skipped.length} upload(s) by its type filter: ${skipped.join(', ')}`);

    // Everything listed counts as seen (the newest MAX_NEW_PER_CHECK are posted, older backlog is not), except
    // uploads whose send failed or never ran: those stay unseen so the next check posts them.
    const nextSeen = [...new Set([...uploads.map(u => u.id).filter(id => !failed.has(id)), ...seen])].slice(0, SEEN_KEEP);
    await pool.execute(
      'UPDATE youtube_feeds SET seen_video_ids = ?, last_video_id = ?, failed_count = 0, last_error = NULL WHERE id = ?',
      [JSON.stringify(nextSeen), uploads[0].id, feed.id]
    );
    logger.info(`[YouTubeFeed] Feed ${feed.id} posted ${posted.length} upload(s) from ${source}${path === 'push' ? ' (push)' : ''}: ${posted.join(', ')}`);
  } catch (error) {
    reportFail(`youtube:${feed.youtube_channel_id}`, error, { platform: 'youtube', label: `YouTube ${feed.channel_name || feed.youtube_channel_id}` });
    // Circuit breaker: track consecutive failures, suspend after 5 in a row
    // for 24h. Stops "channel doesn't exist" feeds from spamming the logs +
    // burning HTTP requests on every check cycle.
    try {
      const [r] = await pool.execute(
        `UPDATE youtube_feeds
         SET failed_count = failed_count + 1,
             last_error = ?,
             suspended_until = CASE WHEN failed_count + 1 >= 5 THEN DATE_ADD(NOW(), INTERVAL 24 HOUR) ELSE suspended_until END
         WHERE id = ?`,
        [String(error.message || error).slice(0, 240), feed.id]
      );
      if (r.affectedRows > 0) {
        const newCount = (feed.failed_count || 0) + 1;
        if (newCount === 5) {
          logger.error(`[YouTubeFeed] Suspending feed ${feed.id} (channel "${feed.youtube_channel_id}") for 24h after 5 consecutive failures: ${error.message}`);
          const logGuild = global.botManager?.getClientForGuild?.(feed.guild_id)?.guilds.cache.get(feed.guild_id)
            || client?.guilds?.cache?.get(feed.guild_id);
          void logFeatureEvent(() => (logGuild), 'system.featureDisabled', () => ({
            title: '⛔ Feature Auto-Disabled',
            description: 'YouTube upload alerts for a channel were paused for 24 hours after 5 failed checks in a row. They resume automatically; if it keeps failing, check the YouTube channel ID.',
            fields: [
              ['Feature', 'YouTube upload alerts'],
              ['Why', `5 failed checks in a row: ${String(error.message || error).slice(0, 200)}`, false],
              ['YouTube channel', feed.channel_name || feed.youtube_channel_id],
              ['Posts to', feed.discord_channel_id ? `<#${feed.discord_channel_id}>` : null],
              ['Resumes', `<t:${Math.floor(Date.now() / 1000) + 24 * 3600}:R>`],
            ],
          }));
        }
      }
    } catch (_) { /* meta-failure on the failure counter — don't compound */ }
    logger.warn(`[YouTubeFeed] Failed to process feed for channel ID ${feed.youtube_channel_id}:`, error.message);
  }
}

export { checkYouTubeFeeds };
