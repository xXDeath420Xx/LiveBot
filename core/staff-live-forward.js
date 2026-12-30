/**
 * Staff live links in the watched channels (e.g. #self-promo and the staff signup channels).
 *
 * Staff streams are announced by tracking (their subscriptions post in their tier's live channel with the tier's
 * Live Notis ping, once per stream). A pasted link is never reposted, so a stream gets one post and one ping:
 *   - a link to the poster's OWN tracked stream is removed, with a short note that it posts automatically;
 *   - any other link (someone else's stream, or one we can't tie to them) is left where it is, untouched.
 * Either way the message is consumed, so the self-promo auto-tracker does not turn staff links into self-promo
 * subscriptions (it would credit the poster with whatever channel they shared).
 *
 * Until H-885 (2026-12-18) staff links were moved to the tier channel with the tier ping. Tracked staff then got two
 * posts per stream, and links to other people's shows went out as "<staff> is now LIVE" with a ping.
 *
 * Config (per guild), set on the Self-promo page under "Links staff post themselves" (dashboard/routes/api/features/staff-links.js):
 *   staff_live_forward(guild_id, enabled, watch_channel_ids JSON)
 *   staff_live_forward_roles(guild_id, role_id)   having one of these roles is what makes a member "staff" here. Its other columns (the
 *                                                channel and ping of a tier) are from before H-885 and are not read any more.
 */
import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { linkedUserSql } from './streamer-links.js';
import { resolveYouTubeVideoChannelId } from '../utils/platforms/youtube-resolve.js';
import { channelUcFor } from '../utils/platforms/youtube.js';

// Broad stream-link detector — includes Rumble VIDEO links (rumble.com/v…),
// which the channel-only stream-url-parser deliberately doesn't match.
const STREAM_LINK = /https?:\/\/(?:www\.|m\.)?(twitch\.tv|kick\.com|youtube\.com|youtu\.be|rumble\.com|tiktok\.com|facebook\.com|fb\.gg)\/\S+/i;
const NOTICE_MS = 15_000;

const CACHE = new Map(); // guildId -> { enabled, watch:Set, roles:[...], ts }
const TTL = 60_000;

const channelList = (row) => { try { return JSON.parse(row?.watch_channel_ids || '[]').map(String); } catch { return []; } };

/** The settings as the Self-promo page shows them. */
export async function staffLinkSettings(guildId) {
  const [[row]] = await pool.execute('SELECT enabled, watch_channel_ids FROM staff_live_forward WHERE guild_id = ?', [guildId]);
  const [roles] = await pool.execute('SELECT role_id FROM staff_live_forward_roles WHERE guild_id = ?', [guildId]);
  return { on: Number(row?.enabled) === 1, channels: channelList(row), roles: roles.map((r) => String(r.role_id)) };
}

/** Save them. The channels and roles stay when it is switched off, so it can be switched on again as it was. */
export async function saveStaffLinkSettings(guildId, { on, channels, roles }) {
  await pool.execute(
    'INSERT INTO staff_live_forward (guild_id, enabled, watch_channel_ids) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), watch_channel_ids = VALUES(watch_channel_ids)',
    [guildId, on ? 1 : 0, JSON.stringify(channels)]);
  const [before] = await pool.execute('SELECT role_id FROM staff_live_forward_roles WHERE guild_id = ?', [guildId]);
  const had = before.map((r) => String(r.role_id));
  for (const id of had.filter((x) => !roles.includes(x))) await pool.execute('DELETE FROM staff_live_forward_roles WHERE guild_id = ? AND role_id = ?', [guildId, id]);
  for (const id of roles.filter((x) => !had.includes(x))) await pool.execute("INSERT INTO staff_live_forward_roles (guild_id, role_id, live_channel_id) VALUES (?, ?, '')", [guildId, id]);
  invalidateStaffForwardCache(guildId);
}

async function loadConfig(guildId) {
  const hit = CACHE.get(guildId);
  if (hit && Date.now() - hit.ts < TTL) return hit;
  let cfg = { enabled: false, watch: new Set(), roles: [], ts: Date.now() };
  try {
    const [rows] = await pool.execute('SELECT enabled, watch_channel_ids FROM staff_live_forward WHERE guild_id=?', [guildId]);
    if (rows.length) {
      cfg.enabled = !!rows[0].enabled;
      cfg.watch = new Set(channelList(rows[0]));
      const [rr] = await pool.execute('SELECT role_id FROM staff_live_forward_roles WHERE guild_id=?', [guildId]);
      cfg.roles = rr;
    }
  } catch (e) {
    logger.error('[StaffLiveForward] config load failed', { error: e.message, guildId });
  }
  CACHE.set(guildId, cfg);
  return cfg;
}

/** Invalidate the cache for a guild after a config change. */
function invalidateStaffForwardCacheInProcess(guildId) { CACHE.delete(guildId); }

/**
 * The stream a message links to: { platform, handle?, videoId? }, or null when there is no stream link.
 * twitch.tv/<login> and kick.com/<slug> give a handle; YouTube gives the @handle or /channel/UC… id when the link
 * names the channel, otherwise the video id (watch?v=, /live/, /shorts/, youtu.be/).
 */
export function parseStreamLink(content) {
  const m = String(content || '').match(STREAM_LINK);
  if (!m) return null;
  let url;
  try { url = new URL(m[0]); } catch { return null; }
  const host = url.hostname.replace(/^(www|m)\./, '').toLowerCase();
  const parts = url.pathname.split('/').filter(Boolean);
  if (host === 'twitch.tv') return parts[0] && parts[0] !== 'videos' ? { platform: 'twitch', handle: parts[0].toLowerCase() } : { platform: 'twitch' };
  if (host === 'kick.com') return parts[0] ? { platform: 'kick', handle: parts[0].toLowerCase() } : { platform: 'kick' };
  if (host === 'youtu.be') return parts[0] ? { platform: 'youtube', videoId: parts[0] } : { platform: 'youtube' };
  if (host === 'youtube.com') {
    const v = url.searchParams.get('v');
    if (v) return { platform: 'youtube', videoId: v };
    if (['live', 'shorts', 'embed'].includes(parts[0]) && parts[1]) return { platform: 'youtube', videoId: parts[1] };
    if (parts[0]?.startsWith('@')) return { platform: 'youtube', handle: parts[0].slice(1).toLowerCase() };
    if (parts[0] === 'channel' && parts[1]) return { platform: 'youtube', handle: parts[1] };
    return { platform: 'youtube' };
  }
  return { platform: host.split('.')[0] };
}

/** Does this tracked streamer row ({ platform, username, platform_user_id }) name the link's channel? Handles only. */
export function sameHandle(link, row) {
  if (!link?.handle || link.platform !== row.platform) return false;
  const h = link.handle.toLowerCase();
  return [row.username, row.platform_user_id].some((v) => v && String(v).replace(/^@/, '').toLowerCase() === h);
}

/**
 * The poster's tracked subscription in this guild that the link is for, or null.
 * A YouTube video link is tied to a channel only when the poster has a tracked YouTube channel (2 quota units).
 */
export async function ownTrackedStream(link, rows, { videoChannel = resolveYouTubeVideoChannelId, handleChannel = channelUcFor } = {}) {
  if (!link) return null;
  const same = rows.filter((r) => r.platform === link.platform);
  if (!same.length) return null;
  const byHandle = same.find((r) => sameHandle(link, r));
  if (byHandle) return byHandle;
  if (link.platform !== 'youtube' || !link.videoId) return null;
  const uc = await videoChannel(link.videoId).catch(() => null);
  if (!uc) return null;
  for (const r of same) {
    const mine = await handleChannel(r.platform_user_id || r.username).catch(() => null);
    if (mine && mine === uc) return r;
  }
  return null;
}

async function trackedStreamsOf(userId, guildId) {
  const [rows] = await pool.execute(
    `SELECT st.platform, st.username, st.platform_user_id, s.announcement_channel_id
       FROM subscriptions s JOIN streamers st ON st.streamer_id = s.streamer_id
      WHERE s.guild_id = ? AND ${await linkedUserSql('s', 'st')} = ? AND (s.paused IS NULL OR s.paused = 0)`,
    [guildId, userId]);
  return rows;
}

/** Tell the poster their stream is announced automatically; the note removes itself. */
async function noticeTracked(message, channelId) {
  const text = `<@${message.author.id}> you're tracked, so your stream posts in <#${channelId}> on its own when you go live. No need to post the link.`;
  const note = await message.channel.send({ content: text, allowedMentions: { users: [message.author.id] } }).catch(() => null);
  if (note) setTimeout(() => note.delete().catch(() => {}), NOTICE_MS).unref?.();
}

/**
 * @returns {Promise<boolean>} true if the message was handled here (staff link in a watched channel).
 */
export async function handleStaffLiveForward(message) {
  try {
    if (!message.guild || !message.author || message.author.bot) return false;
    const content = message.content || '';
    if (!STREAM_LINK.test(content)) return false; // fast path: no stream link

    const cfg = await loadConfig(message.guild.id);
    if (!cfg.enabled || !cfg.watch.has(message.channel.id) || !cfg.roles.length) return false;

    const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
    if (!member) return false;
    if (!cfg.roles.some((r) => member.roles.cache.has(r.role_id))) return false; // not staff → normal self-promo

    const own = await ownTrackedStream(parseStreamLink(content), await trackedStreamsOf(message.author.id, message.guild.id));
    if (own) {
      await message.delete().catch(() => { /* original may already be gone */ });
      await noticeTracked(message, own.announcement_channel_id);
      logger.info('[StaffLiveForward] own tracked stream link removed (posted by tracking)', {
        guildId: message.guild.id, user: message.author.id, platform: own.platform, streamer: own.username,
      });
    } else {
      logger.info('[StaffLiveForward] staff link left in place (not their tracked stream)', {
        guildId: message.guild.id, user: message.author.id, channel: message.channel.id,
      });
    }
    return true;
  } catch (e) {
    logger.error('[StaffLiveForward] handler error', { error: e.message });
    return false;
  }
}

export default handleStaffLiveForward;

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidateStaffForwardCache(...args) { const r = invalidateStaffForwardCacheInProcess(...args); publishInvalidate('core/staff-live-forward.js#invalidateStaffForwardCache', args); return r; }
registerInvalidator('core/staff-live-forward.js#invalidateStaffForwardCache', invalidateStaffForwardCacheInProcess);
