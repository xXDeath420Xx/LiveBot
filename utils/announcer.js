import { EmbedBuilder, WebhookClient, DiscordAPIError } from 'discord.js';
import pool from './db.js';
import logger from './logger.js';
import { pingsIn } from '../core/ping-rules.js';
import { notTold, peopleToTell, pingMessages, tellMeRow, tellMeSwitch } from '../core/go-live-pings.js';
import { renderStreamCard } from './stream-card.js';
import { openSecret } from './secret-field.js';
import { resolveStyle, sizePreviewUrl } from '../core/stream-render-style.js';
import { mayCreate as mayCreateWebhook, register as registerWebhook } from '../core/webhook-registry.js';
import crypto from 'crypto';
import { createEditGovernor, parseUnexpected429 } from './announcement-edit-governor.js';
import { renderAnnounceTemplate, firstTodayFor } from './announce-template.js';
import { isForeignChannel } from '../core/feed-target.js';
import { channelIn, fetchChannelIn } from './guild-channel.js';
import { publicFetch } from './safe-fetch.js';

// Webhook client cache to reduce Discord API calls (5 minute TTL)
const webhookCache = new Map();   // by server and channel: what one server may use says nothing about another
const webhookKey = (guildId, channelId) => `${guildId}:${channelId}`;
const WEBHOOK_CACHE_TTL = 5 * 60 * 1000;
const MAX_WEBHOOK_CACHE = 500;

// ── Streamer avatar attachments ──────────────────────────────────────────────
//
// Discord re-hosts embed images through its own proxy, and that proxy cannot fetch
// Twitch's CDN — hotlinked previews AND avatars both come back unresolved (0x0) and
// render as broken images. Uploading the picture as a real attachment sidesteps the
// proxy entirely: Discord stores the bytes itself, so it always renders.
//
// The same streamer is announced in many guilds, so the bytes are cached in-process
// and each avatar is downloaded roughly once a day rather than once per announcement.
const avatarCache = new Map(); // url -> { buffer, name, fetchedAt }
const AVATAR_CACHE_TTL = 24 * 60 * 60 * 1000;
const MAX_AVATAR_CACHE = 300;
const MAX_AVATAR_BYTES = 8 * 1024 * 1024; // far above any avatar; Discord takes more (core/upload-limit.js)

/**
 * Download a streamer avatar for attaching to an embed.
 * @returns {Promise<{attachment: Buffer, name: string}|null>} null if it can't be fetched —
 *          callers fall back to hotlinking, which is no worse than before.
 */
async function fetchAvatarAttachment(url) {
    if (!url || typeof url !== 'string' || !/^https:\/\//i.test(url)) return null;

    const cached = avatarCache.get(url);
    if (cached && Date.now() - cached.fetchedAt < AVATAR_CACHE_TTL) {
        return { attachment: cached.buffer, name: cached.name };
    }

    try {
        const res = await publicFetch(url, { timeoutMs: 8000, maxBytes: MAX_AVATAR_BYTES, accept: 'image/*' });
        if (!res.ok) {
            logger.warn(`[Announcer] Avatar fetch ${res.status} for ${url}`, { category: 'announcer' });
            return null;
        }

        const type = res.headers.get('content-type') || '';
        if (!type.startsWith('image/')) {
            logger.warn(`[Announcer] Avatar not an image (${type}) for ${url}`, { category: 'announcer' });
            return null;
        }

        const buffer = Buffer.from(await res.arrayBuffer());
        if (!buffer.length || buffer.length > MAX_AVATAR_BYTES) {
            logger.warn(`[Announcer] Avatar size rejected (${buffer.length} bytes) for ${url}`, { category: 'announcer' });
            return null;
        }

        // The filename must match the attachment:// reference in the embed
        const ext = type.includes('png') ? 'png' : type.includes('gif') ? 'gif' : type.includes('webp') ? 'webp' : 'jpg';
        const name = `avatar.${ext}`;

        if (avatarCache.size >= MAX_AVATAR_CACHE && !avatarCache.has(url)) {
            avatarCache.delete(avatarCache.keys().next().value);
        }
        avatarCache.set(url, { buffer, name, fetchedAt: Date.now() });
        return { attachment: buffer, name };
    } catch (error) {
        logger.warn(`[Announcer] Could not download avatar ${url}: ${error.message}`, { category: 'announcer' });
        return null;
    }
}

/**
 * Get cached webhook client or null if expired/missing
 */
function getCachedWebhook(guildId, channelId) {
    const key = webhookKey(guildId, channelId);
    const cached = webhookCache.get(key);
    if (cached && Date.now() - cached.timestamp < WEBHOOK_CACHE_TTL) {
        return cached.client;
    }
    if (cached) {
        webhookCache.delete(key);
    }
    return null;
}

/**
 * Cache a webhook client
 */
function cacheWebhook(guildId, channelId, webhookClient) {
    const key = webhookKey(guildId, channelId);
    // Enforce max size
    if (webhookCache.size >= MAX_WEBHOOK_CACHE && !webhookCache.has(key)) {
        const oldestKey = webhookCache.keys().next().value;
        webhookCache.delete(oldestKey);
    }
    webhookCache.set(key, {
        client: webhookClient,
        timestamp: Date.now()
    });
}

/**
 * Clear cached webhook for a channel (call when webhook is deleted/changed)
 */
function invalidateWebhookCache(guildId, channelId) {
    webhookCache.delete(webhookKey(guildId, channelId));
}

// Platform color definitions
// The server-wide message from the dashboard's Announcement defaults, used when a subscription has
// no message of its own. The dashboard used to pre-fill this exact text into the box, so it was
// saved by every server that only meant to pick a channel; it counts as "not set" so those servers'
// alerts do not suddenly gain a text line.
const PREFILLED_DEFAULT_MESSAGE = '{streamer} is now live on {platform}! {url}';
function serverDefaultMessage(message) {
    const text = typeof message === 'string' ? message.trim() : '';
    return text && text !== PREFILLED_DEFAULT_MESSAGE ? text : null;
}

const platformColors = {
    twitch: '#9146FF',
    youtube: '#FF0000',
    kick: '#52E252',
    tiktok: '#00f2ea',
    default: '#36393f'
};

const WEBHOOK_NAME_PREFIX = 'CertiFried MultiTool';

/**
 * Retrieves or creates a webhook client for a channel of this server (with caching)
 */
async function getWebhookClient(client, guildId, channelId, desiredName, desiredAvatarURL) {
    // Nothing goes through a webhook, a remembered one included, before the channel is confirmed for this server.
    const textChannel = await channelIn(client, guildId, channelId);
    if (!textChannel?.isTextBased()) {
        logger.warn(`[Webhook Manager] Channel ${channelId} is not a text channel of this server.`, { guildId, category: 'announcer' });
        return null;
    }

    const cachedClient = getCachedWebhook(guildId, channelId);
    if (cachedClient) {
        logger.debug(`[Webhook Manager] Using cached webhook for channel ${channelId}.`, {
            guildId,
            category: 'announcer'
        });
        return cachedClient;
    }

    logger.debug(`[Webhook Manager] Processing channel ${channelId}.`, {
        guildId,
        category: 'announcer'
    });

    try {
        // Priority 1: the webhook link this server saved for the channel (one that another server saved for it is not looked at)
        const [rows] = await pool.execute(
            'SELECT webhook_url FROM channel_settings WHERE channel_id = ? AND guild_id = ?',
            [channelId, guildId]
        );
        const channelSettings = rows[0];

        if (channelSettings && channelSettings.webhook_url) {
            logger.info(`[Webhook Manager] Using custom webhook URL for channel ${channelId}.`, {
                guildId,
                channelId,
                category: 'announcer'
            });
            // Sealed at rest (utils/secret-field.js, privacy 2026-11-22).
            const webhookClient = new WebhookClient({ url: await openSecret(channelSettings.webhook_url) });
            webhookClient.typedIn = true;   // not ours: Discord refuses a post with a button from it
            cacheWebhook(guildId, channelId, webhookClient);
            return webhookClient;
        }


        const botMember = await textChannel.guild.members.fetch(client.user.id).catch(() => null);
        if (!botMember) {
            logger.error(`[Webhook Manager] Could not fetch bot's own member object in guild ${textChannel.guild.id}.`, {
                guildId: textChannel.guild.id,
                category: 'announcer'
            });
            return undefined;
        }

        const permissions = textChannel.permissionsFor(botMember);
        if (!permissions || !permissions.has(['ManageWebhooks', 'SendMessages'])) {
            logger[firstTodayFor(`webhook-permission:${channelId}`) ? 'warn' : 'debug'](`[Webhook Manager] Missing ManageWebhooks or SendMessages permission in channel ${channelId}.`, {
                guildId: textChannel.guild.id,
                category: 'announcer'
            });
            return null;
        }

        const webhooks = await textChannel.fetchWebhooks();
        let webhook = webhooks.find(wh => wh.owner?.id === client.user.id && wh.name.startsWith(WEBHOOK_NAME_PREFIX));

        if (webhook) {
            // Reuse existing webhook
            logger.info(`[Webhook Manager] Reusing existing webhook ${webhook.id} in channel ${channelId}.`, {
                guildId: textChannel.guild.id,
                channelId,
                webhookId: webhook.id,
                category: 'announcer'
            });
            const webhookClient = new WebhookClient({ id: webhook.id, token: webhook.token });
            cacheWebhook(guildId, channelId, webhookClient);
            // Record on reuse too, not just creation — most guilds already have this webhook
            // from before the registry existed, and would otherwise never appear in the list.
            registerWebhook({
                guildId: textChannel.guild.id, channelId, webhook, name: webhook.name,
            }).catch(() => {});
            return webhookClient;
        }

        // If no existing webhook, check limit before creating
        if (webhooks.size >= 15) {
            logger[firstTodayFor(`webhook-limit:${channelId}`) ? 'error' : 'debug'](`[Webhook Manager] Maximum number of webhooks (15) reached in channel ${channelId}. Cannot create new webhook.`, {
                guildId: textChannel.guild.id,
                channelId,
                category: 'announcer'
            });
            return null;
        }

        // A server can refuse webhook creation — announcements then fall back to being posted
        // as the bot itself rather than with the streamer's name and avatar.
        if (!(await mayCreateWebhook(textChannel.guild.id))) {
            logger.info(`[Webhook Manager] Webhook creation is disabled for guild ${textChannel.guild.id}; posting as the bot instead.`, {
                guildId: textChannel.guild.id,
                channelId,
                category: 'announcer'
            });
            return null;
        }

        // Create new webhook with generic name
        logger.info(`[Webhook Manager] Creating new webhook in channel ${channelId}.`, {
            guildId: textChannel.guild.id,
            channelId,
            category: 'announcer'
        });
        const newWebhook = await textChannel.createWebhook({
            name: WEBHOOK_NAME_PREFIX,
            avatar: client.user.displayAvatarURL(),
            reason: 'For stream announcements - username/avatar set per message'
        });
        const webhookClient = new WebhookClient({ id: newWebhook.id, token: newWebhook.token });
        cacheWebhook(guildId, channelId, webhookClient);
        registerWebhook({
            guildId: textChannel.guild.id, channelId, webhook: newWebhook, name: WEBHOOK_NAME_PREFIX,
        }).catch(() => {});
        return webhookClient;

    } catch (e) {
        logger.error(`[Webhook Manager] Failed to get or update webhook.`, {
            guildId,
            channelId: channelId,
            errorMessage: e.message,
            errorStack: e.stack,
            category: 'announcer'
        });
        return undefined;
    }
}

/**
 * Detach a subscription from an announcement channel Discord says no longer exists.
 *
 * Guarded on an exact match against the subscription's own column: `targetChannelId`
 * may have been resolved from a live-routing rule or the guild default, and clearing
 * the subscription in that case would be wrong. Any stale live_announcements rows for
 * the dead channel go too — they hold a UNIQUE (guild, platform, username, channel)
 * slot that reserveAnnouncementSlot could otherwise never reclaim.
 */
async function clearDeadAnnouncementChannel(subContext, targetChannelId, guildDefaultChannelId = null) {
    if (!subContext?.guild_id || !subContext?.streamer_id || !targetChannelId) return;

    try {
        // Only when the server has another channel to fall back on. Without one, clearing the column would
        // just drop the go-live silently and lose WHICH channel was meant; the dashboard's setup warning
        // (core/perm-drift.js: "channel no longer exists") tells the admin to pick a new one instead.
        const fallback = guildDefaultChannelId && String(guildDefaultChannelId) !== String(targetChannelId);
        if (fallback) {
            const [result] = await pool.execute(
                `UPDATE subscriptions SET announcement_channel_id = NULL
                 WHERE guild_id = ? AND streamer_id = ? AND announcement_channel_id = ?`,
                [subContext.guild_id, subContext.streamer_id, targetChannelId]
            );
            if (result.affectedRows > 0) {
                logger.info(`[Announcer] Cleared deleted announcement channel ${targetChannelId} from subscription (the server default takes over)`, {
                    guildId: subContext.guild_id, streamerId: subContext.streamer_id, category: 'announcer'
                });
            }
        }

        // This streamer's rows in that channel only. The whole-channel delete this used to run forgot every
        // OTHER live post tracked there too, which then came back as ghost and late duplicate posts (B-5, D-4).
        await pool.execute(
            'DELETE FROM live_announcements WHERE guild_id = ? AND channel_id = ? AND streamer_id = ?',
            [subContext.guild_id, targetChannelId, subContext.streamer_id]
        );
    } catch (error) {
        logger.error('[Announcer] Failed to clear deleted announcement channel', {
            guildId: subContext.guild_id, channelId: targetChannelId, error: error.message, category: 'announcer'
        });
    }
}

/** Discord's Unknown Channel: the only fetch error that means a channel was really deleted. */
export function isChannelGone(error) {
    return error?.code === 10003 || error?.rawError?.code === 10003;
}

// A deleted announcement channel is logged once per (server, channel) per process, not every check.
const deadChannelsLogged = new Set();
function logDeadChannelOnce(guildId, channelId) {
    const key = `${guildId}:${channelId}`;
    if (deadChannelsLogged.has(key)) return;
    deadChannelsLogged.add(key);
    // DEBUG, not WARN (2026-11-23): a deleted channel is the server's own setup and its dashboard shows the warning. As a
    // WARN it raised a [NewError] line per such server after every deploy.
    logger.debug(`[Announcer] Announcement channel ${channelId} was deleted in ${guildId} (Unknown Channel). Go-lives for it are skipped until an admin picks another channel; the server's dashboard shows a setup warning.`, {
        guildId, channelId, category: 'announcer'
    });
}

/**
 * True while live_announcements still points at this exact message. Used before re-posting a
 * message Discord says is gone (10008): when the stream checker has already ended the stream it
 * deletes both the message and the row, so a missing row means "ended on purpose", not "lost".
 * Without this, an edit that stalled behind a slow Discord queue (the announcement updater's 60 s
 * timeout does not cancel the request) finished minutes later with stale live data and re-posted
 * announcements for streams that had already ended - 2026-11-18, in one busy server.
 * Fails open (true) on a DB error so a genuinely lost message still gets replaced.
 */
async function stillTrackedForResend(subContext, liveData, targetChannelId, messageId) {
    try {
        const [rows] = await pool.query(
            `SELECT 1 FROM live_announcements
              WHERE guild_id = ? AND channel_id = ? AND platform = ? AND username = ? AND message_id = ?
              LIMIT 1`,
            [subContext.guild_id, targetChannelId, liveData.platform, liveData.username, String(messageId)]
        );
        if (rows.length) return true;
        logger.warn(`[Announcer] Not re-posting ${liveData.username}: message ${messageId} is gone and no longer tracked (stream already ended or replaced)`, {
            guildId: subContext.guild_id, channelId: targetChannelId, messageId, category: 'announcer'
        });
        return false;
    } catch (err) {
        logger.warn('[Announcer] Resend tracking check failed - re-posting anyway', { error: err.message, category: 'announcer' });
        return true;
    }
}

/**
 * Live-post edits go through one governor (utils/announcement-edit-governor.js, H-311). The stream
 * checker and the announcement updater both edit live posts, and their timeouts only stop waiting:
 * the Discord request keeps going. On 2026-11-17 22:02 one busy server's requests for its
 * announcement channel started queueing for minutes; each pass queued more edits behind the stuck
 * ones (twitch-preview posts were edited by both jobs on every pass, changed or not), and the
 * backlog never drained until a restart (374 timeouts overnight). Now an edit is skipped when the
 * rendered post is unchanged, when only viewers / the preview frame moved within the last 4 minutes,
 * while another edit in the same channel is running, while Discord has the channel rate limited
 * (both the 'rateLimited' event and unexpected 429s), and past 6 edits per channel per minute.
 * New posts are never held back.
 */
const editGovernor = createEditGovernor();
const watchedRest = new WeakSet();

/** Feed Discord's rate-limit signals for a REST client into the governor (once per client). */
function watchRestLimits(rest, botKey, fixedChannelId = null) {
    if (!rest || typeof rest.on !== 'function' || watchedRest.has(rest)) return;
    watchedRest.add(rest);
    const channelOf = (route, major) => fixedChannelId || (String(route || '').startsWith('/channels/') ? major : null);
    rest.on('rateLimited', (info) => {
        const retryAfterMs = info.retryAfter ?? info.timeToReset;
        if (info.global) editGovernor.noteRateLimit({ botKey, global: true, retryAfterMs });
        else {
            const channelId = channelOf(info.route, info.majorParameter);
            if (channelId) editGovernor.noteRateLimit({ botKey, channelId, retryAfterMs });
        }
    });
    // Unexpected 429s (shared and sub-limits) make discord.js sleep without a 'rateLimited' event;
    // they are only visible in its debug stream.
    rest.on('restDebug', (message) => {
        const hit = parseUnexpected429(message);
        if (!hit) return;
        const retryAfterMs = Math.max(hit.retryAfterMs, hit.sublimitMs);
        if (hit.global) editGovernor.noteRateLimit({ botKey, global: true, retryAfterMs });
        else {
            const channelId = channelOf(hit.route, hit.majorParameter);
            if (channelId) editGovernor.noteRateLimit({ botKey, channelId, retryAfterMs });
        }
    });
}

/** What the post will show: `major` = what people read, `minor` = what drifts (viewers, frame). */
function renderFingerprint({ renderStyle, liveData, content, subContext, guildSettings, teamSettings, embed, avatarFile, tellMe }) {
    const sha1 = (v) => crypto.createHash('sha1').update(v).digest('hex');
    let image = null;
    try { image = embed.toJSON().image?.url || null; } catch { image = null; }
    const major = sha1(JSON.stringify([
        renderStyle, liveData.platform, liveData.username, liveData.title || null, liveData.game || null,
        liveData.url || null, liveData.profileImageUrl || null, content || null,
        subContext?.post_as_streamer ?? null, guildSettings?.use_webhook_persona ?? null,
        subContext?.override_nickname || null, subContext?.override_avatar_url || null,
        teamSettings?.webhook_avatar_url || null, tellMe,
    ]));
    const minor = sha1(JSON.stringify([
        liveData.viewerCount ?? null, liveData.startedAt ? String(liveData.startedAt) : null, image, embed.data?.footer?.text || null,
        avatarFile?.attachment ? sha1(avatarFile.attachment) : null,
    ]));
    return { major, minor };
}

const heldBackLogged = new Map(); // `${bot}:${channel}:${reason}` -> last logged
const HELD_BACK_REASONS = {
    'message-in-flight': 'the previous edit of this post is still running',
    'channel-busy': 'another edit in this channel is still running',
    'rate-limited': 'Discord has this channel rate limited',
    'channel-budget': 'this channel has had its 6 edits for the minute',
};
function noteHeldBack(verdict, ctx, liveData, subContext) {
    if (['unchanged', 'refreshed-recently', 'cannot-edit'].includes(verdict.reason)) {
        logger.debug(`[Announcer] No edit for ${liveData?.username}: ${verdict.reason}`, { channelId: ctx.channelId, messageId: ctx.messageId, category: 'announcer' });
        return;
    }
    const key = `${ctx.botKey}:${ctx.channelId}:${verdict.reason}`;
    const t = Date.now();
    if (t - (heldBackLogged.get(key) || 0) < 10 * 60_000) return;
    if (heldBackLogged.size > 2000) heldBackLogged.clear();
    heldBackLogged.set(key, t);
    const wait = verdict.waitMs ? ` (${Math.round(verdict.waitMs / 1000)}s)` : '';
    logger.info(`[Announcer] Holding back live-post edits in channel ${ctx.channelId}: ${HELD_BACK_REASONS[verdict.reason] || verdict.reason}${wait}. The next pass updates them (logged once per 10 min per channel)`, {
        guildId: subContext?.guild_id, channelId: ctx.channelId, messageId: ctx.messageId, reason: verdict.reason, category: 'announcer'
    });
}

/**
 * The ping for a new post, in messages of its own before it: an edit of the post would swallow the notification. First the role the server
 * mentions, then the members who asked to be told about this streamer.
 * @returns {Promise<string|null>} the ids of the messages, separated by commas: they are deleted with the post
 */
async function sendPings(channel, { mention, tellMe, streamerId, username, startedAt }) {
    if (!channel) return null;
    const ids = [];
    for (const message of pingMessages({ mention, people: tellMe ? await peopleToTell({ channel, streamerId, startedAt }) : [] })) {
        try {
            ids.push((await channel.send(message)).id);
        } catch (err) {
            logger.warn(`[Announcer] Failed to send ping message for ${username}:`, { error: err.message, category: 'announcer' });
            notTold({ guildId: channel.guildId, streamerId, people: message.allowedMentions.users });
        }
    }
    return ids.join(',') || null;
}

// Channels where Discord did not take a post. There the next post goes first and its ping follows once it is up: a channel where the bot may write
// but not post embeds would otherwise ping its role again every few minutes, for as long as somebody streams.
const refusesPosts = new Set();

/** A new post and its ping. The ping of a post that did not arrive is taken back. */
async function sendWithPings(channelId, channel, who, send) {
    const pingLater = refusesPosts.has(channelId);
    let pingMessageId = pingLater ? null : await sendPings(channel, who);
    let message;
    try {
        message = await send();
    } catch (err) {
        refusesPosts.add(channelId);
        for (const id of (pingMessageId || '').split(',').filter(Boolean)) await channel.messages.delete(id).catch(() => {});
        throw err;
    }
    refusesPosts.delete(channelId);
    if (pingLater) pingMessageId = await sendPings(channel, who);
    if (message) message.pingMessageId = pingMessageId;
    return message;
}

/** Discord said no: a permission is gone, the webhook was deleted. The next try hears the same, unlike after an outage or "too many requests". */
const isRefusal = (error) => error instanceof DiscordAPIError && error.status >= 400 && error.status < 500 && error.status !== 429;

/** An edit of a post that is up failed; the post stays. After the last try there is one line in the log and no further edit until the stream ends. */
function noteEditFailed(error, messageId, liveData, subContext) {
    const refusal = isRefusal(error), last = refusal && editGovernor.recordRefused(String(messageId));
    logger[refusal && !last ? 'debug' : 'warn'](last
        ? `[Announcer] The go-live post of ${liveData.username} cannot be edited any more (${error.message}); it stays as it is until the stream ends`
        : `[Announcer] Failed to edit existing announcement — keeping existing message - ${error.message}`, {
        guildId: subContext.guild_id, messageId, error: error.message, category: 'announcer'
    });
}

/** Viewers, the most there were, and the time live, under a post that is up. null when the platform tells neither. */
export function liveLine({ viewerCount, peakViewers, startedAt }, now = Date.now()) {
    const parts = [];
    const viewers = Number(viewerCount ?? NaN);   // null: the platform does not tell
    if (Number.isFinite(viewers)) parts.push(`${viewers} viewer${viewers === 1 ? '' : 's'}`, `peak ${Math.max(viewers, Number(peakViewers) || 0)}`);
    const minutes = Math.floor((now - new Date(startedAt || NaN).getTime()) / 60_000);
    if (minutes >= 0) parts.push(`live ${minutes >= 60 ? `${Math.floor(minutes / 60)}h ` : ''}${minutes % 60}m`);
    return parts.join(' · ') || null;
}

async function updateAnnouncement(client, subContext, liveData, existingAnnouncement, guildSettings, channelSettings, teamSettings, targetChannelId) {
    if (client?.rest) watchRestLimits(client.rest, client.user?.id || 'bot');
    const editCtx = {
        messageId: existingAnnouncement?.message_id ? String(existingAnnouncement.message_id) : null,
        channelId: targetChannelId ? String(targetChannelId) : null,
        botKey: client?.user?.id || 'bot',
        began: false,
    };
    try {
        return await updateAnnouncementNow(client, subContext, liveData, existingAnnouncement, guildSettings, channelSettings, teamSettings, targetChannelId, editCtx);
    } finally {
        if (editCtx.began) editGovernor.end(editCtx);
    }
}

/**
 * The message of a go-live post: what the real post and the preview on the Streamers page (core/post-previews/go-live.js) both show.
 * @param {{ liveData: object, subContext: object, guildSettings: object|null, channelId: string, up?: boolean }} p  up: the post is there already and is edited
 */
export async function goLivePost({ liveData, subContext, guildSettings, channelId, up = false }) {
    const platformName = liveData.platform.charAt(0).toUpperCase() + liveData.platform.slice(1);
    const platformColor = (platformColors[liveData.platform] || platformColors.default);

    const embed = new EmbedBuilder()
        .setColor(platformColor)
        .setAuthor({ name: `${liveData.username} is LIVE on ${platformName}!`, url: liveData.url })
        .setTitle(liveData.title || 'Untitled Stream')
        .setURL(liveData.url)
        .setTimestamp();
    if (liveData.game) embed.addFields({ name: 'Playing', value: liveData.game, inline: true });

    // How this announcement gets drawn is a per-streamer / per-channel / per-guild choice.
    //
    //   'twitch' (the default) hotlinks the platform's live preview as the embed image with the
    //   streamer's avatar as the thumbnail — the look the unified community channel has always
    //   had. Hotlinking was abandoned here once because Discord's proxy stopped resolving
    //   Twitch's preview CDN (previews came back 0x0 and rendered broken); that has since
    //   stopped being true, so it is the default again.
    //
    //   'card' uploads the card we render ourselves. Platform-independent and immune to any
    //   proxy trouble, at the cost of being our layout rather than Twitch's. It degrades in two
    //   steps — card → bare avatar attachment → hotlinked avatar — so a failure at any stage
    //   still shows something.
    const { style: renderStyle } = await resolveStyle({
        guildId: subContext.guild_id,
        channelId,
        streamerId: subContext.streamer_id,
    });

    let avatarFile = null;

    if (renderStyle === 'card') {
        const avatar = liveData.profileImageUrl ? await fetchAvatarAttachment(liveData.profileImageUrl) : null;
        const cardPng = await renderStreamCard({
            username: liveData.username,
            title: liveData.title,
            game: liveData.game,
            viewers: liveData.viewerCount,
            startedAt: liveData.startedAt,
            platform: liveData.platform,
            avatarBuffer: avatar?.attachment,
        });

        if (cardPng) {
            // description= populates Discord's alt-text/aria-label for screen readers.
            avatarFile = {
                attachment: cardPng,
                name: 'stream.png',
                description: `Live preview card for ${liveData.username} on ${platformName}${liveData.game ? ` playing ${liveData.game}` : ''}`.slice(0, 1024),
            };
            embed.setImage('attachment://stream.png');
        } else if (avatar) {
            avatarFile = { ...avatar, description: `${liveData.username} avatar`.slice(0, 1024) };
            embed.setThumbnail(`attachment://${avatar.name}`);
        } else if (liveData.profileImageUrl) {
            embed.setThumbnail(liveData.profileImageUrl);
        }
    } else {
        // Bucket the cache-buster so an edited embed pulls a newer frame instead of the one
        // Discord proxied when the announcement first went out.
        // TikTok's is a signed address of a picture that does not change: nothing is added to it.
        const preview = sizePreviewUrl(liveData.thumbnailUrl, { bucket: liveData.platform === 'tiktok' ? null : Math.floor(Date.now() / 300000) });
        if (preview) embed.setImage(preview);
        if (liveData.profileImageUrl) embed.setThumbnail(liveData.profileImageUrl);
        if (Number.isFinite(Number(liveData.viewerCount ?? NaN))) {
            embed.addFields({ name: 'Viewers', value: Number(liveData.viewerCount).toLocaleString(), inline: true });
        }
    }
    // Under a post that has been up for a while, whoever wrote it: "12 viewers · peak 40 · live 1h 5m".
    const line = up ? liveLine(liveData) : null;
    if (line) embed.setFooter({ text: line });

    // Escape Discord markdown characters in usernames to prevent formatting issues
    const safeUsername = liveData.username.replace(/([_*~`|\\])/g, '\\$1');

    const messageTemplate = subContext.custom_message || serverDefaultMessage(guildSettings?.announcement_message);
    // utils/announce-template.js: the placeholder list and the safety net for bad stored templates.
    let content = messageTemplate
        ? renderAnnounceTemplate(messageTemplate, {
            username: safeUsername,
            streamer: safeUsername,
            platform: platformName,
            url: liveData.url,
            title: (liveData.title || 'Untitled Stream').replace(/([_*~`|\\])/g, '\\$1'),
            // YouTube names no category; its title has always stood here, and messages were written with that.
            game: (liveData.game || (liveData.platform === 'youtube' && liveData.title) || 'N/A').replace(/([_*~`|\\])/g, '\\$1'),
            everyone: '@everyone',
            // A TikTok creator's message doubles as the new-video text, which may use these two.
            ...(liveData.platform === 'tiktok' ? { description: '', here: '@here' } : {}),
        }, {
            onUnknown: (tokens) => {
                if (!firstTodayFor(`announce:${subContext.guild_id}`)) return;
                logger.warn(`[Announcer] Go-live template in guild ${subContext.guild_id} has unknown placeholders ${tokens.map(t => `{${t}}`).join(' ')}; rendered with the braces dropped (a link becomes {url}). Fix it on the dashboard.`, {
                    guildId: subContext.guild_id, subscriptionId: subContext.subscription_id ?? null,
                    source: subContext.custom_message ? 'subscription' : 'server_default', category: 'announcer',
                });
            },
        })
        : null;
    // Discord rejects content over 2000 characters, which would lose the whole announcement.
    if (content && content.length > 2000) content = content.slice(0, 2000);
    // The pings the server wrote into its own text ({everyone}, @here, a role) go out; one in a stream title does not.
    // Named on every message below: without it no role is pinged (core/ping-rules.js), and a webhook client has no default at all.
    const allowedMentions = pingsIn(messageTemplate && renderAnnounceTemplate(messageTemplate, {
        everyone: '@everyone', ...(liveData.platform === 'tiktok' ? { here: '@here' } : {}),
    }));
    return { embed, avatarFile, content, allowedMentions, renderStyle };
}

/** The name and the picture a go-live post carries, and whether that takes a webhook (useWebhookPersona, or the server's own bot picture). */
export async function postedAs(client, { liveData, subContext, guildSettings, channelSettings = null, teamSettings = null }) {
    // Load guild appearance overrides (custom bot avatar from dashboard)
    let guildAppearance = null;
    try {
        const [appearanceRows] = await pool.execute(
            'SELECT bot_avatar_url, bot_nickname FROM guild_config WHERE guild_id = ?',
            [subContext.guild_id]
        );
        if (appearanceRows.length > 0) guildAppearance = appearanceRows[0];
    } catch { /* ignore */ }

    // Determine if this guild uses webhook persona (streamer name/avatar) or bot-direct mode
    // A subscription can override the server: 1 = post as the streamer, 0 = as the bot.
    const subPersona = subContext.post_as_streamer;
    const useWebhookPersona = subPersona === 1 || subPersona === 0
        ? subPersona === 1
        : guildSettings?.use_webhook_persona === 1;
    // If guild has a custom avatar configured, force webhook mode so the custom avatar appears
    const hasCustomAvatar = !!guildAppearance?.bot_avatar_url;

    // Always use platform username, not Discord username
    let finalNickname = liveData.username;
    // Start with custom guild avatar, team avatar, or default bot avatar
    let finalAvatarURL = guildAppearance?.bot_avatar_url || teamSettings?.webhook_avatar_url || client.user.displayAvatarURL();

    if (useWebhookPersona) {
        // If streamer has linked Discord account, use their Discord avatar
        if (subContext.discord_user_id) {
            try {
                const discordUser = await client.users.fetch(subContext.discord_user_id);
                if (discordUser) {
                    finalAvatarURL = discordUser.displayAvatarURL({ size: 256 });
                }
            } catch (error) {
                logger.warn(`[Announcer] Failed to fetch Discord user avatar for ${liveData.username}`, {
                    discordUserId: subContext.discord_user_id,
                    error,
                    category: 'announcer'
                });
                finalAvatarURL = liveData.profileImageUrl || finalAvatarURL;
            }
        } else {
            finalAvatarURL = liveData.profileImageUrl || finalAvatarURL;
        }

        // Allow channel/subscriber-specific overrides
        if (channelSettings?.override_avatar_url) finalAvatarURL = channelSettings.override_avatar_url;
        if (subContext.override_avatar_url) finalAvatarURL = subContext.override_avatar_url;
        if (subContext.override_nickname) finalNickname = subContext.override_nickname;
        else if (channelSettings?.override_nickname) finalNickname = channelSettings.override_nickname;
    }

    // If guild has a custom avatar but is in bot-direct mode, use the guild's
    // custom bot name for the webhook (not the streamer's name)
    if (!useWebhookPersona && hasCustomAvatar) {
        finalNickname = guildAppearance?.bot_nickname || client.user.username;
    }
    return { useWebhookPersona, hasCustomAvatar, finalNickname, finalAvatarURL };
}

/**
 * Updates or creates a stream announcement
 */
async function updateAnnouncementNow(
    client,
    subContext,
    liveData,
    existingAnnouncement,
    guildSettings,
    channelSettings,
    teamSettings,
    targetChannelId,
    editCtx = null
) {
    if (!liveData || typeof liveData.platform !== 'string') {
        logger.error(`[Announcer] Invalid liveData for ${subContext.username}.`, {
            guildId: subContext.guild_id,
            category: 'announcer'
        });
        return null;
    }

    // Update profile image if changed
    if (liveData.profileImageUrl && liveData.profileImageUrl !== subContext.profile_image_url) {
        pool.execute(
            'UPDATE streamers SET profile_image_url = ? WHERE streamer_id = ?',
            [liveData.profileImageUrl, subContext.streamer_id]
        ).catch((dbError) => {
            logger.error(`[Announcer] Failed to update profile image.`, {
                error: dbError,
                guildId: subContext.guild_id,
                category: 'announcer'
            });
        });
    }

    if (!targetChannelId) return null;

    let channelError = null;
    // Whatever id was saved, a server's post only ever goes to a channel of that server. One we know to be another server's is said in the log.
    if (isForeignChannel(client.channels.cache.get(targetChannelId), subContext.guild_id)) {
        if (firstTodayFor(`foreign:${subContext.guild_id}:${targetChannelId}`)) {
            logger.warn(`[Announcer] Not posting ${liveData.username} for ${subContext.guild_id}: channel ${targetChannelId} belongs to another server. Pick a channel of the server on the dashboard.`, {
                guildId: subContext.guild_id, channelId: targetChannelId, category: 'announcer',
            });
        }
        return null;
    }
    const targetChannel = await fetchChannelIn(client, subContext.guild_id, targetChannelId).catch((e) => { channelError = e; return null; });

    const { embed, avatarFile, content, allowedMentions, renderStyle } = await goLivePost({ liveData, subContext, guildSettings, channelId: targetChannelId, up: !!existingAnnouncement?.message_id });

    // Build ping mention separately — sent as its own message so edits don't suppress the notification
    let pingMention = null;
    if (subContext.ping_role_id) {
        pingMention = subContext.ping_role_id === 'everyone' ? '@everyone' : `<@&${subContext.ping_role_id}>`;
    }

    // "Tell me next time" under the post, where staff switched it on (core/go-live-pings.js). An edit adds or removes it.
    const tellMe = !!subContext.streamer_id && !!(await tellMeSwitch(subContext.guild_id));
    const button = tellMe ? [tellMeRow(subContext.streamer_id)] : [];

    // A post that somebody deleted is made again in the middle of the stream. Its ping stands in the channel already: nobody is pinged a
    // second time, and it is the one that has to go after the stream.
    const pingOfLost = existingAnnouncement?.message_id ? existingAnnouncement.ping_message_id ?? existingAnnouncement.pingMessageId ?? null : null;

    const sendNew = async (channel, send) => {
        if (pingOfLost) return Object.assign(await send(), { pingMessageId: pingOfLost });
        return sendWithPings(String(targetChannelId), channel, { mention: pingMention, tellMe, streamerId: subContext.streamer_id, username: liveData.username, startedAt: liveData.startedAt }, send);
    };

    // H-311: may this edit go out now? (New posts always go out.)
    const renderFp = renderFingerprint({ renderStyle, liveData, content, subContext, guildSettings, teamSettings, embed, avatarFile, tellMe });
    if (editCtx?.messageId && editCtx.channelId) {
        const verdict = editGovernor.check({ ...editCtx, ...renderFp });
        if (!verdict.ok) {
            noteHeldBack(verdict, editCtx, liveData, subContext);
            // Unchanged: the post already shows this, so callers may record it as current. The same when it cannot be edited any more:
            // there is nothing to try again. Anything else was not applied: null, so callers keep their old state and retry.
            return verdict.reason === 'unchanged' || verdict.reason === 'cannot-edit'
                ? { id: editCtx.messageId, unchanged: true, pingMessageId: existingAnnouncement?.ping_message_id ?? existingAnnouncement?.pingMessageId ?? null }
                : null;
        }
        editGovernor.begin(editCtx);
        editCtx.began = true;
    }

    try {
        const { useWebhookPersona, hasCustomAvatar, finalNickname, finalAvatarURL } = await postedAs(client, { liveData, subContext, guildSettings, channelSettings, teamSettings });

        // The post as the bot itself sends it.
        const botMessageOptions = {
            content: content || undefined,
            embeds: [embed],
            components: button,
            ...(avatarFile ? { files: [avatarFile] } : {})
        };

        // The streamer's name and picture, or the server's own bot picture, need a webhook. Where the bot may not use one
        // (Manage Webhooks is missing or the server switched it off), it posts itself: a go-live in the wrong look is better
        // than none (LIVE-34, 2026-12-29). Staff are told by the permission check (core/perm-drift.js).
        let webhookClient = null;
        if (targetChannel && (useWebhookPersona || hasCustomAvatar)) {
            // Whoever wrote a post edits it. A webhook does not find a post the bot wrote, and would send a second one.
            const existingPost = existingAnnouncement?.message_id
                ? await targetChannel.messages.fetch(existingAnnouncement.message_id).catch(() => null)
                : null;
            if (!existingPost || existingPost.webhookId) {
                webhookClient = await getWebhookClient(client, subContext.guild_id, targetChannelId, finalNickname, finalAvatarURL);
                if (!webhookClient && firstTodayFor(`webhook:${subContext.guild_id}:${targetChannelId}`)) {
                    logger.warn(`[Announcer] No webhook in channel ${targetChannelId}: go-live posts there are sent as the bot, not in the streamer's name`, {
                        guildId: subContext.guild_id, channelId: targetChannelId, category: 'announcer'
                    });
                }
            }
        }

        // ── Bot-direct mode: send as the bot via channel.send() ──
        if (!webhookClient) {
            const channel = targetChannel;

            if (!channel) {
                // Only Discord's Unknown Channel (10003) means the channel is gone. Anything else (the owning
                // bot still logging in after a restart, a client that cannot see that server, a 5xx or a rate
                // limit) is temporary: skip this pass and try again on the next one. 2026-11-21 16:40 the main
                // client, which cannot see a custom bot's server, got 50001 during boot and this path wiped
                // two subscriptions' channel and every live post tracked in a channel that still exists.
                if (isChannelGone(channelError)) {
                    logDeadChannelOnce(subContext.guild_id, targetChannelId);
                    await clearDeadAnnouncementChannel(subContext, targetChannelId, guildSettings?.announcement_channel_id ?? guildSettings?.guild_channel_id);
                } else {
                    logger.warn(`[Announcer] Channel ${targetChannelId} not reachable for bot-direct send (code ${channelError?.code ?? 'none'}); retrying next check`, {
                        guildId: subContext.guild_id, category: 'announcer', code: channelError?.code ?? null
                    });
                }
                return null;
            }

            let shouldSendNew = !existingAnnouncement?.message_id;
            botMessageOptions.allowedMentions = botMessageOptions.content ? allowedMentions : { parse: [] };

            if (existingAnnouncement?.message_id) {
                try {
                    const existingMsg = await channel.messages.fetch(existingAnnouncement.message_id);
                    // Only the message author can edit — if this was a webhook message, edit will fail
                    if (existingMsg.author.id === client.user.id) {
                        // attachments: [] ALWAYS — not just when re-uploading. It drops the previous
                        // upload so a re-rendered card replaces it instead of leaving a second,
                        // stale copy behind; and when this announcement has switched to the
                        // platform-preview style there is no new file at all, so without it the old
                        // card stays bolted to the message, still reading LIVE, under the preview.
                        const editedMessage = await existingMsg.edit({ ...botMessageOptions, attachments: [] });
                        if (editedMessage?.id) editGovernor.recordApplied(String(editedMessage.id), renderFp);
                        logger.debug(`[Announcer] Bot-direct message edited for ${liveData.username} - Message ID: ${editedMessage?.id || 'NO_ID'}`, {
                            username: liveData.username, channelId: targetChannelId, messageId: editedMessage?.id, category: 'announcer'
                        });
                        // Preserve the ping message id across edits so it isn't lost on save/cleanup
                        if (editedMessage) editedMessage.pingMessageId = existingAnnouncement?.ping_message_id ?? existingAnnouncement?.pingMessageId ?? null;
                        return editedMessage;
                    } else {
                        // Existing message was sent by webhook — leave it alone until stream ends
                        logger.info(`[Announcer] Existing announcement for ${liveData.username} is a webhook message — skipping edit, will use bot-direct on next stream`, {
                            username: liveData.username, channelId: targetChannelId, messageId: existingAnnouncement.message_id, category: 'announcer'
                        });
                        if (existingMsg) existingMsg.pingMessageId = existingAnnouncement?.ping_message_id ?? existingAnnouncement?.pingMessageId ?? null;
                        return existingMsg;
                    }
                } catch (e) {
                    if (e instanceof DiscordAPIError && e.code === 10008) {
                        if (!(await stillTrackedForResend(subContext, liveData, targetChannelId, existingAnnouncement.message_id))) return null;
                        logger.warn(`[Announcer] Old message not found (code 10008) - sending new bot-direct message for ${liveData.username}`, {
                            username: liveData.username, messageId: existingAnnouncement.message_id, channelId: targetChannelId, category: 'announcer'
                        });
                        shouldSendNew = true;
                    } else {
                        // Message exists but edit failed for other reason — don't spam a new one
                        noteEditFailed(e, existingAnnouncement.message_id, liveData, subContext);
                        return null;
                    }
                }
            }

            if (shouldSendNew) {
                // Send ping as separate message first (so it triggers a notification that survives embed edits)
                const sentMessage = await sendNew(channel, () => channel.send(botMessageOptions));
                if (sentMessage?.id) editGovernor.recordApplied(String(sentMessage.id), renderFp);
                logger.info(`[Announcer] Bot-direct message sent for ${liveData.username} - Message ID: ${sentMessage?.id || 'NO_ID'}`, {
                    username: liveData.username, channelId: targetChannelId, messageId: sentMessage?.id, pingMessageId: sentMessage?.pingMessageId, category: 'announcer'
                });
                pool.execute(
                    'INSERT INTO global_stats (id, total_announcements) VALUES (1, 1) ON DUPLICATE KEY UPDATE total_announcements = total_announcements + 1'
                );
                return sentMessage;
            }
            return null;
        }

        // ── Webhook persona mode: send as the streamer via webhook ──
        // A WebhookClient has its own REST queue; its limits apply to this channel.
        if (webhookClient.rest) watchRestLimits(webhookClient.rest, editCtx?.botKey || client.user?.id || 'bot', String(targetChannelId));

        // Cache-bust the avatar URL so Discord doesn't serve a stale/failed cached version
        const cacheBustedAvatar = finalAvatarURL && !finalAvatarURL.includes('cdn.discordapp.com')
            ? `${finalAvatarURL}${finalAvatarURL.includes('?') ? '&' : '?'}v=${Math.floor(Date.now() / 3600000)}`
            : finalAvatarURL;

        const messageOptions = {
            username: finalNickname,
            avatarURL: cacheBustedAvatar,
            content: content || undefined,
            embeds: [embed],
            // Only a webhook the bot made may carry a button; Discord refuses the whole post from any other.
            ...(webhookClient.typedIn ? {} : { components: button, withComponents: true }),
            ...(avatarFile ? { files: [avatarFile] } : {})
        };

        // Debug: Log embed structure for Kick
        if (liveData.platform === 'kick') {
            const embedData = embed.toJSON();
            logger.info(`[Announcer] Embed data for ${liveData.username}:`, {
                hasImage: !!embedData.image,
                imageUrl: embedData.image?.url,
                embedKeys: Object.keys(embedData),
                category: 'announcer'
            });
        }

        messageOptions.allowedMentions = messageOptions.content ? allowedMentions : { parse: [] };

        // Try to edit existing message if it exists
        let shouldSendNew = !existingAnnouncement?.message_id;

        if (existingAnnouncement?.message_id) {
            try {
                // attachments: [] ALWAYS — see the bot-direct edit above. Conditioning it on
                // avatarFile left the old card attached whenever the new render had no file,
                // which is every edit once an announcement uses the platform-preview style.
                const editedMessage = await webhookClient.editMessage(existingAnnouncement.message_id,
                    { ...messageOptions, attachments: [] });
                if (editedMessage?.id) editGovernor.recordApplied(String(editedMessage.id), renderFp);
                logger.debug(`[Announcer] Message edited for ${liveData.username} - Message ID: ${editedMessage?.id || 'NO_ID'}`, {
                    username: liveData.username,
                    channelId: targetChannelId,
                    messageId: editedMessage?.id,
                    category: 'announcer'
                });
                // Preserve the ping message id across edits so it isn't lost on save/cleanup
                if (editedMessage) editedMessage.pingMessageId = existingAnnouncement?.ping_message_id ?? existingAnnouncement?.pingMessageId ?? null;
                return editedMessage;
            } catch (e) {
                // Gone only when the channel says so too: a webhook does not find a post either when an earlier webhook wrote it
                // (staff deleted that one). As long as the post is there, there is no second one.
                const gone = e instanceof DiscordAPIError && e.code === 10008
                    && await targetChannel?.messages.fetch({ message: existingAnnouncement.message_id, force: true }).then(() => false, isGone);
                if (!gone) {
                    if (e?.code === 10015) invalidateWebhookCache(subContext.guild_id, targetChannelId); // Unknown Webhook: it was deleted
                    noteEditFailed(e, existingAnnouncement.message_id, liveData, subContext);
                    return null;
                }
                if (!(await stillTrackedForResend(subContext, liveData, targetChannelId, existingAnnouncement.message_id))) return null;
                logger.warn(`[Announcer] Old message not found (code 10008) - sending new message for ${liveData.username}`, {
                    username: liveData.username,
                    messageId: existingAnnouncement.message_id,
                    channelId: targetChannelId,
                    category: 'announcer'
                });
                shouldSendNew = true;
            }
        }

        // Send new message if no existing message or if old message was deleted
        if (shouldSendNew) {
            // Send ping as separate bot-direct message first (not via webhook, so it triggers a real notification)
            const sentMessage = await sendNew(targetChannel, () => webhookClient.send(messageOptions).catch((e) => {
                // Refused: the webhook was deleted, or Discord does not accept this name. The bot posts it. On any other error the
                // post may have arrived, so nothing is sent a second time.
                if (!isRefusal(e) || !targetChannel) throw e;
                invalidateWebhookCache(subContext.guild_id, targetChannelId);
                logger.warn(`[Announcer] Webhook refused the go-live post of ${liveData.username} (${e.message}); sent as the bot`, {
                    guildId: subContext.guild_id, channelId: targetChannelId, category: 'announcer'
                });
                return targetChannel.send({ ...botMessageOptions, allowedMentions: messageOptions.allowedMentions });   // the same pings
            }));
            if (sentMessage?.id) editGovernor.recordApplied(String(sentMessage.id), renderFp);
            logger.info(`[Announcer] Message sent for ${liveData.username} - Message ID: ${sentMessage?.id || 'NO_ID'}`, {
                username: liveData.username,
                channelId: targetChannelId,
                messageId: sentMessage?.id,
                hasId: !!sentMessage?.id,
                pingMessageId: sentMessage?.pingMessageId,
                category: 'announcer'
            });
            pool.execute(
                'INSERT INTO global_stats (id, total_announcements) VALUES (1, 1) ON DUPLICATE KEY UPDATE total_announcements = total_announcements + 1'
            );
            return sentMessage;
        }
    } catch (error) {
        logger.error(`[Announcer] CRITICAL Failure for ${liveData.username}.`, {
            error,
            guildId: subContext.guild_id,
            channelId: targetChannelId,
            category: 'announcer'
        });
        return null;
    }
}

// Discord says the message (10008 Unknown Message) or its whole channel (10003 Unknown Channel) no longer
// exists. For a delete that is the goal already reached, and for a stream-ended edit there is nothing left
// to edit: either way the tracking record can go. Anything else (missing access, network) stays a failure
// to retry. These used to be indistinguishable (`.catch(() => null)`), so a message someone deleted by
// hand was retried every cycle forever.
const GONE_CODES = new Set([10003, 10008]);
const isGone = (error) => GONE_CODES.has(error?.code);

/** For `failed` below: the channel cannot be used. Without an error and without a channel the bot has not heard of its servers yet. */
const whyNoChannel = (channel, error) => (error ? { why: `the channel cannot be reached (${error.message})`, refused: isRefusal(error) }
    : { why: channel ? 'the channel has no messages' : 'the bot is not connected yet', refused: !!channel });

/**
 * Deletes an announcement message.
 * @param {(x: { why: string, refused: boolean }) => void} failed  told why it did not work: refused is a no from Discord, which stays a no;
 *   otherwise it was away. The caller tries again and writes the log (core/stream-manager.js endPost).
 * @returns {Promise<boolean>} true when it is gone, also when somebody deleted it before
 */
async function deleteAnnouncement(client, guildId, channelId, messageId, failed = () => {}) {
    try {
        let channelError = null;
        const channel = await fetchChannelIn(client, guildId, channelId).catch(error => { channelError = error; return null; });
        if (!channel?.isTextBased()) {
            if (isGone(channelError)) {
                logger.info(`[Announcer] Channel ${channelId} no longer exists; announcement ${messageId} went with it`, {
                    channelId, messageId, category: 'announcer'
                });
                return true;
            }
            failed(whyNoChannel(channel, channelError));
            return false;
        }

        let fetchError = null;
        const message = await channel.messages.fetch(messageId).catch(error => { fetchError = error; return null; });
        if (!message && isGone(fetchError)) {
            logger.info(`[Announcer] Announcement ${messageId} was already deleted from channel ${channelId}`, {
                channelId, messageId, category: 'announcer'
            });
            return true;
        }
        if (message) {
            await message.delete();
            logger.info(`[Announcer] Deleted announcement message ${messageId} in channel ${channelId}`, {
                channelId,
                messageId,
                category: 'announcer'
            });
            return true;
        } else {
            failed({ why: `the message cannot be read (${fetchError?.message || 'no answer'})`, refused: isRefusal(fetchError) });
            return false;
        }
    } catch (error) {
        if (isGone(error)) return true; // deleted between the fetch and the delete
        failed({ why: error.message, refused: isRefusal(error) });
        return false;
    }
}

/**
 * The ended post's text. "VODs not enabled" is only said for Twitch, where getLatestVod actually checked; Kick and
 * YouTube without a replay just say the stream ended (core/stream-end-vod.js, 2026-12-03).
 */
export function streamEndedDescription(platform, vod) {
    if (vod?.url) return `**[${vod.label || 'Watch the VOD'}](${vod.url})**${vod.title ? `\n${vod.title}` : ''}`;
    if (String(platform || '').toLowerCase() === 'twitch') return 'This streamer does not have VODs enabled — sorry you missed the stream!';
    return 'The stream has ended — sorry you missed it!';
}

/**
 * What a go-live post is changed into when the stream has ended.
 * @param {{ guildId: string, channelId: string, username: string, platform: string, vod: object|null, url?: string, game?: string }} p  url and game: from the post that was up
 */
export async function streamEndedPost({ guildId, channelId, username, platform, vod, url = null, game = null }) {
    const platformName = platform.charAt(0).toUpperCase() + platform.slice(1);

    const embed = new EmbedBuilder()
        .setColor('#808080')
        .setAuthor({ name: `${username} was LIVE on ${platformName}`, url: url || undefined })
        .setTitle('Stream has ended')
        .setTimestamp();

    if (url) embed.setURL(url);

    embed.setDescription(streamEndedDescription(platform, vod));

    // The live card has "LIVE" painted into the image, so it must not survive the stream.
    // Replace it with a greyed-out OFFLINE card; if that can't be rendered, drop the image
    // altogether rather than leave a card still claiming the stream is live.
    //
    // Either way the edit must pass `attachments: []` — without it Discord keeps the old
    // upload, and because the new embed no longer references attachment://stream.png it
    // would hang below the message as a bare image still reading LIVE.
    // In 'twitch' style there is no card to replace — the live preview is a hotlink, and
    // Twitch keeps serving that URL (stale frame or offline placeholder) after the stream
    // ends. Dropping the image is the honest end state; the avatar thumbnail stays.
    let offlineFile = null;
    try {
        const [[streamer]] = await pool.execute(
            'SELECT streamer_id, profile_image_url FROM streamers WHERE username = ? AND platform = ? LIMIT 1',
            [username, platform]
        );
        const { style: endedStyle } = await resolveStyle({
            guildId,
            channelId,
            streamerId: streamer?.streamer_id,
        });

        if (endedStyle === 'card') {
            const avatar = streamer?.profile_image_url ? await fetchAvatarAttachment(streamer.profile_image_url) : null;
            const png = await renderStreamCard({
                username,
                title: 'Stream has ended',
                game: game || null,
                platform,
                avatarBuffer: avatar?.attachment,
                offline: true,
            });
            if (png) {
                offlineFile = { attachment: png, name: 'stream.png' };
                embed.setImage('attachment://stream.png');
            }
        } else if (streamer?.profile_image_url) {
            embed.setThumbnail(streamer.profile_image_url);
        }
    } catch (error) {
        logger.warn(`[Announcer] Could not build offline card for ${username}: ${error.message}`, { category: 'announcer' });
    }
    return { embed, offlineFile };
}

/**
 * Edits an announcement to show "stream has ended" with optional VOD link.
 * Used instead of deleting for specific guild/channel combos.
 *
 * @param {import('discord.js').Client} client - Discord client
 * @param {string} guildId - The server the post is in
 * @param {string} channelId - Channel containing the message
 * @param {string} messageId - Message to edit
 * @param {string} username - Streamer username
 * @param {string} platform - Platform name
 * @param {{ url: string, title: string } | null} vod - VOD info or null
 * @param {(x: { why: string, refused: boolean }) => void} failed - see deleteAnnouncement
 * @returns {Promise<boolean>} true if edited successfully
 */
async function editAnnouncementStreamEnded(client, guildId, channelId, messageId, username, platform, vod, failed = () => {}) {
    try {
        let channelError = null;
        const channel = await fetchChannelIn(client, guildId, channelId).catch(error => { channelError = error; return null; });
        if (!channel?.isTextBased()) {
            if (isGone(channelError)) return true; // the channel is gone: nothing left to edit
            failed(whyNoChannel(channel, channelError));
            return false;
        }

        let fetchError = null;
        const message = await channel.messages.fetch(messageId).catch(error => { fetchError = error; return null; });
        if (!message) {
            if (isGone(fetchError)) return true; // someone deleted it: nothing left to edit
            failed({ why: `the message cannot be read (${fetchError?.message || 'no answer'})`, refused: isRefusal(fetchError) });
            return false;
        }

        const { embed, offlineFile } = await streamEndedPost({
            guildId, channelId, username, platform, vod,
            url: message.embeds[0]?.url, game: message.embeds[0]?.fields?.find(f => f.name === 'Playing')?.value,
        });

        // Webhook messages can only be edited via the webhook client, not message.edit().
        // Pass empty content explicitly so any @everyone/role mention left in the original
        // message body clears on edit (Discord preserves prior `content` if you don't supply it).
        if (message.webhookId) {
            const webhookClient = await getWebhookClient(client, guildId, channelId);
            if (!webhookClient) {
                failed({ why: 'the webhook it was sent with cannot be used any more', refused: webhookClient === null });
                return false;
            }
            await webhookClient.editMessage(messageId, {
                content: '', embeds: [embed], attachments: [], ...(offlineFile ? { files: [offlineFile] } : {})
            });
        } else {
            await message.edit({
                content: '', embeds: [embed], attachments: [], ...(offlineFile ? { files: [offlineFile] } : {})
            });
        }

        logger.info(`[Announcer] Edited announcement to stream-ended for ${username}`, {
            channelId, messageId, hasVod: !!vod, isWebhook: !!message.webhookId, category: 'announcer'
        });
        return true;
    } catch (error) {
        failed({ why: error.message, refused: isRefusal(error) });
        return false;
    }
}

export { updateAnnouncement, getWebhookClient, deleteAnnouncement, editAnnouncementStreamEnded, invalidateWebhookCache };
export default { updateAnnouncement, getWebhookClient, deleteAnnouncement, editAnnouncementStreamEnded, invalidateWebhookCache };
