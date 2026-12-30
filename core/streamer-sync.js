/**
 * Universal cross-platform streamer sync.
 *
 * When a Discord user is added to a guild's stream list on ANY one platform,
 * this pulls in every OTHER platform account that is known to be theirs
 * (Twitch / Kick / YouTube / TikTok …) and subscribes those too — so
 * nobody has to add each platform by hand (death420's request, generalized).
 *
 * Known to be theirs: accounts they signed in to, and what this server itself
 * knows (its own links, the Twitch account Discord shows them streaming on).
 * What somebody claimed or typed in another server does not count here
 * (core/streamer-links.js).
 *
 * Safety: it only ADDS platforms not yet subscribed in the guild; it never
 * re-routes or touches an existing subscription (so protected placements like
 * Admins/Mods/VIP/Founder lists are left alone).
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import {
  isStreamerAlreadyTracked, getTeamSubscriptionId, createStreamerAndSubscription,
} from './self-promo-handler.js';
import { findBlockedStreamer } from './streamer-blocklist.js';
import { linkedUserSql, signedInAccounts } from './streamer-links.js';

const keyOf = (platform, username) => `${platform}:${String(username).toLowerCase()}`;

// Only LIVE-stream platforms are synced as self-promo subscriptions. TikTok IS
// live (utils/platforms/tiktok.js isStreamerLive via tiktok-live-connector, wired
// into stream-manager's platformModules). Only true FEED platforms (instagram /
// facebook) are excluded — they have no go-live concept.
const LIVE_PLATFORMS = new Set(['twitch', 'kick', 'youtube', 'tiktok']);

/**
 * Pure: merge platform rows from `streamers` and `community_twitch_links` into a
 * deduped list of {platform, username, platformUserId}. streamers wins on a tie.
 */
export function mergePlatformSources(streamerRows = [], twitchLinkRows = []) {
  const map = new Map();
  for (const r of streamerRows) {
    if (!r.platform || !r.username) continue;
    map.set(keyOf(r.platform, r.username), {
      platform: r.platform, username: r.username, platformUserId: r.platform_user_id ?? null,
    });
  }
  for (const r of twitchLinkRows) {
    if (!r.twitch_username) continue;
    const k = keyOf('twitch', r.twitch_username);
    if (!map.has(k)) map.set(k, { platform: 'twitch', username: r.twitch_username, platformUserId: r.twitch_user_id ?? null });
  }
  return [...map.values()];
}

/** Every platform account that is known in this server to be this member's. */
export async function getLinkedPlatforms(discordUserId, guildId) {
  const [streamerRows] = await pool.execute(
    `SELECT DISTINCT s.platform, s.username, s.platform_user_id FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
     WHERE sub.guild_id = ? AND ${await linkedUserSql()} = ?`,
    [guildId, discordUserId]
  );
  const mine = [...(await signedInAccounts()).values()].filter(a => a.userId === String(discordUserId));
  if (mine.length) {
    const [known] = await pool.query('SELECT platform, username, platform_user_id FROM streamers WHERE platform_user_id IN (?)', [mine.map(a => a.accountId)]);
    streamerRows.push(...known.filter(r => mine.some(a => a.platform === r.platform && a.accountId === String(r.platform_user_id))));
  }
  let twitchLinkRows = [];
  try {
    [twitchLinkRows] = await pool.execute(
      `SELECT DISTINCT twitch_username, twitch_user_id FROM community_twitch_links
       WHERE discord_user_id = ? AND (link_source = 'oauth' OR (guild_id = ? AND link_source <> 'guess'))`,
      [discordUserId, guildId]
    );
  } catch { /* table optional */ }
  return mergePlatformSources(streamerRows, twitchLinkRows);
}

/**
 * Pure: the subscription settings a synced platform gets. Auto-track passes its mapping's live role and stream-end
 * setting so the extra platforms behave like the one that triggered them; self-promo passes none and keeps its own
 * defaults (createStreamerAndSubscription: no live role, delete + edit on end).
 */
export function syncSubscriptionOptions(opts = {}) {
  const out = {};
  if (opts.liveRoleId) out.liveRoleId = String(opts.liveRoleId);
  if (opts.deleteOnEnd !== undefined && opts.deleteOnEnd !== null) out.deleteOnEnd = opts.deleteOnEnd ? 1 : 0;
  if (opts.editOnEnd !== undefined && opts.editOnEnd !== null) out.editOnEnd = opts.editOnEnd ? 1 : 0;
  return out;
}

/**
 * Subscribe every linked platform for `discordUserId` to `channelId` in `guild`
 * that isn't already subscribed in the guild. Returns the platforms newly added.
 * opts: { liveRoleId, deleteOnEnd, editOnEnd } for the new subscriptions (auto-track's mapping).
 * Accounts on the server's blocked streamers list are skipped.
 */
export async function syncLinkedPlatforms(guild, discordUserId, channelId, opts = {}) {
  const linked = (await getLinkedPlatforms(discordUserId, guild.id)).filter(p => LIVE_PLATFORMS.has(p.platform));
  if (linked.length <= 1) return []; // nothing else to sync

  // Cross-PLATFORM, not cross-account: only add platforms the user has NO
  // subscription on in this guild, and at most ONE account per platform.
  // (Multiple twitch accounts under one Discord id are separate channels, not a
  // single person's cross-platform presence — adding them pollutes curated lists.)
  const [existing] = await pool.execute(
    `SELECT DISTINCT st.platform FROM subscriptions s JOIN streamers st ON st.streamer_id = s.streamer_id
     WHERE s.guild_id = ? AND ${await linkedUserSql('s', 'st')} = ?`,
    [guild.id, discordUserId]
  );
  const havePlatform = new Set(existing.map(r => r.platform));
  const seenPlatform = new Set();
  const toAdd = [];
  for (const p of linked) {
    if (!p.platformUserId) continue;
    if (havePlatform.has(p.platform) || seenPlatform.has(p.platform)) continue;
    seenPlatform.add(p.platform);
    toAdd.push(p);
  }
  if (!toAdd.length) return [];

  const teamId = await getTeamSubscriptionId(guild.id, discordUserId).catch(() => null);
  const subOpts = syncSubscriptionOptions(opts);
  const added = [];
  for (const p of toAdd) {
    try {
      const { tracked } = await isStreamerAlreadyTracked(guild.id, p.platform, p.platformUserId);
      if (tracked) continue; // already subscribed in this guild — never re-route it
      if (await findBlockedStreamer(guild.id, { platform: p.platform, platformUserId: p.platformUserId, username: p.username })) continue;
      const ok = await createStreamerAndSubscription(
        guild.id, p.platform, p.platformUserId, p.username, discordUserId, channelId, teamId, subOpts
      );
      if (ok) added.push(p);
    } catch (err) {
      logger.warn('[StreamerSync] sync failed for platform', {
        error: err.message, platform: p.platform, username: p.username, discordUserId,
      });
    }
  }
  if (added.length) {
    logger.info('[StreamerSync] synced linked platforms', {
      guildId: guild.id, discordUserId, added: added.map(a => `${a.platform}:${a.username}`),
    });
  }
  return added;
}
