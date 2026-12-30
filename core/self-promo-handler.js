/**
 * Self-Promo Channel Handler
 *
 * Config-driven auto-tracking for self-promo channels.
 * Per-guild settings stored in self_promo_config table.
 *
 * When a user posts a stream URL in the configured self-promo channel:
 *   - Parses the URL and validates with platform API
 *   - Already tracked → delete message, DM user (if dm_on_already_tracked)
 *   - Not tracked → create streamer+subscription, delete message, DM user (if dm_on_track)
 *   - Non-link messages → delete (if delete_invalid)
 */

import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import pool from '../utils/db.js';
import { isSnowflake, restartSubscriptions, takenOffText } from './streamer-departure.js';
import { linkedUserSql, linkInServer } from './streamer-links.js';
import logger from '../utils/logger.js';
import { safeJsonArray } from '../utils/safeJson.js';
import { parseStreamUrl } from '../utils/stream-url-parser.js';
import { promotionSubject } from './link-policy.js';
import { levelsEarned, LEVELS_OFF_NOTE } from './leveling-state.js';
import { protectionHold } from './protection-exempt.js';
import { pausedPlatformText } from './paused-platforms.js';
import { firstTodayFor } from '../utils/announce-template.js';
import * as twitchApi from '../utils/platforms/twitch.js';
import * as kickApi from '../utils/platforms/kick.js';

// Config cache per guild
const selfPromoConfigCache = new Map();
const CONFIG_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

// Tracking cache: "guildId:userId:channelId" -> { result, expiresAt }
const trackingCache = new Map();
const TRACKING_CACHE_TTL = 5 * 60 * 1000;

/**
 * Get self-promo config for a guild (cached).
 * @returns {object|null} Config row or null if not configured/disabled
 */
export async function getSelfPromoConfig(guildId) {
    const cached = selfPromoConfigCache.get(guildId);
    if (cached && Date.now() - cached.ts < CONFIG_CACHE_TTL) return cached.data;

    try {
        const [rows] = await pool.execute(
            'SELECT * FROM self_promo_config WHERE guild_id = ? AND enabled = 1',
            [guildId]
        );
        const config = rows[0] || null;
        if (config && typeof config.allowed_platforms === 'string') {
            try { config.allowed_platforms = JSON.parse(config.allowed_platforms); } catch { config.allowed_platforms = []; }
        }
        selfPromoConfigCache.set(guildId, { data: config, ts: Date.now() });
        return config;
    } catch (error) {
        logger.error('[SelfPromo] Error fetching config', { error: error.message, guildId });
        return null;
    }
}

/**
 * Invalidate config cache for a guild (called from dashboard/commands on save).
 */
function invalidateSelfPromoConfigInProcess(guildId) {
    selfPromoConfigCache.delete(guildId);
}

function getCacheKey(guildId, userId, channelId) {
    return `${guildId}:${userId}:${channelId}`;
}

function getCached(key) {
    const entry = trackingCache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
        trackingCache.delete(key);
        return undefined;
    }
    return entry.result;
}

function setCache(key, result) {
    trackingCache.set(key, { result, expiresAt: Date.now() + TRACKING_CACHE_TTL });
}

function normalizeIdentity(value) {
    return (value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function hasCommonSubstring(a, b, minLen = 5) {
    if (a.length < minLen || b.length < minLen) return false;
    for (let i = 0; i + minLen <= a.length; i++) {
        if (b.includes(a.slice(i, i + minLen))) return true;
    }
    return false;
}

// Soft ownership gate so users can't auto-track OTHER people's channels:
// the platform username must look like the poster's Discord identity.
// False negatives (real owners with unrelated Discord names) are handled by
// a mod linking them manually via the dashboard.
export function looksLikeOwnedChannel(member, platformUsername) {
    const target = normalizeIdentity(platformUsername);
    if (target.length < 4) return false;

    const candidates = [
        member.user?.username,
        member.user?.globalName,
        member.nickname,
        member.displayName,
    ].map(normalizeIdentity).filter(c => c.length >= 4);

    for (const cand of candidates) {
        if (cand === target) return true;
        if (cand.includes(target) || target.includes(cand)) return true;
        if (hasCommonSubstring(cand, target, 5)) return true;
    }
    return false;
}

/**
 * Check if a user is tracked in a specific channel.
 * @returns {boolean}
 */
async function isTrackedInChannel(guildId, discordUserId, channelId) {
    const cacheKey = getCacheKey(guildId, discordUserId, channelId);
    const cached = getCached(cacheKey);
    if (cached !== undefined) return cached;

    try {
        const [rows] = await pool.execute(
            `SELECT sub.subscription_id FROM subscriptions sub
             JOIN streamers s ON sub.streamer_id = s.streamer_id
             WHERE sub.guild_id = ? AND ${await linkedUserSql()} = ? AND sub.announcement_channel_id = ?`,
            [guildId, discordUserId, channelId]
        );
        const result = rows.length > 0;
        setCache(cacheKey, result);
        return result;
    } catch (error) {
        logger.error('[SelfPromo] Error checking tracking status', { error: error.message, guildId, discordUserId, channelId });
        return false;
    }
}

/**
 * Validate a username with the platform API and return canonical data.
 * @returns {{ platformUserId: string, canonicalUsername: string } | null}
 */
export async function validatePlatformUser(platform, username) {
    try {
        if (platform === 'twitch') {
            const user = await twitchApi.getTwitchUser(username);
            if (!user) return null;
            return { platformUserId: user.id, canonicalUsername: user.login };
        }

        if (platform === 'kick') {
            const user = await kickApi.getKickUser(username);
            if (!user) return null;
            return { platformUserId: String(user.user.id), canonicalUsername: user.user.username || username };
        }

        if (platform === 'instagram' || platform === 'facebook') {
            // Neither is a supported go-live platform: detecting their Lives needs Meta's App
            // Review, which this bot does not have (Instagram removed twice, Facebook 2026-10-06).
            // A subscription would never announce, so reject the link instead of creating one.
            logger.info(`[SelfPromo] Ignoring ${platform} link @${username} — platform not supported`);
            return null;
        }

        if (pausedPlatformText(platform)) {
            logger.info(`[SelfPromo] Ignoring ${platform} link @${username}: alerts for it are paused`);
            return null;
        }

        // YouTube, TikTok - pass through
        return { platformUserId: username, canonicalUsername: username };
    } catch (error) {
        logger.error(`[SelfPromo] Error validating ${platform} user "${username}"`, { error: error.message });
        return null;
    }
}

/**
 * Create a streamer row and subscription for auto-tracking.
 * @param {string} guildId
 * @param {string} platform
 * @param {string} platformUserId
 * @param {string} canonicalUsername
 * @param {string} discordUserId
 * @param {string|null} channelId - announcement channel (null = falls through to team/guild default)
 * @param {number|null} teamSubscriptionId - team ID if the user is a team member
 * @returns {boolean} true if created successfully. Not for a streamer staff took off the list, unless it is staff who add them (byStaff).
 */
// liveRoleId / deleteOnEnd / editOnEnd: set by auto-track's cross-platform sync (core/streamer-sync.js) so a synced
// platform gets the mapping's live role and stream-end setting. Absent = the self-promo defaults below, as before.
export async function createStreamerAndSubscription(guildId, platform, platformUserId, canonicalUsername, discordUserId, channelId, teamSubscriptionId = null, { trackingOrigin = null, liveRoleId = null, deleteOnEnd = null, editOnEnd = null, byStaff = false } = {}) {
    let connection;
    try {
        connection = await pool.getConnection();

        // Check if streamer already exists — match either canonical key
        // (platform_user_id) OR canonical username, since legacy setup scripts
        // wrote rows with placeholder platform_user_id values like
        // "<username>_id" which collide on the unique_platform_username index
        // when the API-resolved numeric id is later inserted.
        const [existing] = await connection.query(
            'SELECT streamer_id, platform_user_id FROM streamers WHERE platform = ? AND (platform_user_id = ? OR username = ?)',
            [platform, platformUserId, canonicalUsername]
        );

        /*
         * A Discord USERNAME reaching this column is not hypothetical — two rows carried the literal
         * string 'riverstone242', which made every membership check on them fail with 400/50035 forever.
         * Coerced to NULL rather than thrown, so the subscription is still created; it is simply
         * unlinked, and honestly so, instead of carrying an id that can never resolve.
         */
        const linkedDiscordId = isSnowflake(String(discordUserId ?? '')) ? String(discordUserId) : null;
        if (discordUserId && !linkedDiscordId) {
            logger.warn(`[SelfPromo] refusing non-snowflake discord_user_id ${JSON.stringify(discordUserId)} for ${platform}/${canonicalUsername}`);
        }

        let streamerId;
        if (existing.length > 0) {
            streamerId = existing[0].streamer_id;
            // Self-heal: if the existing row has a placeholder platform_user_id
            // that differs from the canonical numeric id we just resolved, fix it.
            if (existing[0].platform_user_id !== platformUserId) {
                await connection.query(
                    'UPDATE streamers SET platform_user_id = ? WHERE streamer_id = ?',
                    [platformUserId, streamerId]
                );
                logger.info('[SelfPromo] healed placeholder platform_user_id', {
                    streamerId, platform, canonicalUsername,
                    old: existing[0].platform_user_id, new: platformUserId
                });
            }
        } else {
            const [result] = await connection.query(
                'INSERT INTO streamers (platform, platform_user_id, username) VALUES (?, ?, ?)',
                [platform, platformUserId, canonicalUsername]
            );
            streamerId = result.insertId;
        }

        // Check if subscription already exists
        const [existingSub] = await connection.query(
            'SELECT subscription_id, team_subscription_id, departed_reason FROM subscriptions WHERE guild_id = ? AND streamer_id = ?',
            [guildId, streamerId]
        );

        if (existingSub.length > 0) {
            // Staff took them off the list: only staff put them back, the row that was kept starts again then.
            const current = existingSub.find(r => r.departed_reason !== 'manual') || existingSub[0];
            const wasRemoved = current.departed_reason === 'manual';
            if (wasRemoved && !byStaff) {
                logger.info('[SelfPromo] Not added: staff took this streamer off the list', { guildId, streamerId });
                return false;
            }
            if (wasRemoved) await restartSubscriptions(guildId, { streamerId }, { db: connection });
            // Already has a team subscription — nothing to change
            if (current.team_subscription_id) {
                if (wasRemoved) return true;
                logger.info('[SelfPromo] Streamer already has team subscription, no changes needed', {
                    guildId, streamerId, teamSubscriptionId: current.team_subscription_id
                });
                return false;
            }
            // Existing non-team subscription — update routing
            if (teamSubscriptionId) {
                // User is now on a team: clear channel override, set team ID
                await connection.query(
                    'UPDATE subscriptions SET announcement_channel_id = NULL, team_subscription_id = ? WHERE subscription_id = ?',
                    [teamSubscriptionId, current.subscription_id]
                );
            } else {
                // Non-team: point to self-promo channel with delete_on_end + edit_on_end
                await connection.query(
                    'UPDATE subscriptions SET announcement_channel_id = ?, delete_on_end = 1, edit_on_end = 1 WHERE subscription_id = ?',
                    [channelId, current.subscription_id]
                );
            }
        } else {
            // New subscription — self-promo subs get edit_on_end=1 by default
            await connection.query(
                // Self-promo means the member posted their OWN link in the server, so this is a
                // member subscription — unless it is a team row, which the roster governs instead.
                `INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, live_role_id, delete_on_end, edit_on_end, team_subscription_id, tracking_origin)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                // A caller that knows better (a member adding a FRIEND's stream) passes trackingOrigin.
                // A team row takes the team's settings, so the auto-track overrides only apply without a team.
                [guildId, streamerId, channelId,
                 teamSubscriptionId ? null : (liveRoleId || null),
                 teamSubscriptionId ? 0 : (deleteOnEnd ?? 1),
                 teamSubscriptionId ? 0 : (editOnEnd ?? 1),
                 teamSubscriptionId,
                 trackingOrigin || (teamSubscriptionId ? 'external' : 'member')]
            );
        }

        // Whose stream it is, for this server only (core/streamer-links.js); a link somebody else has stays.
        if (linkedDiscordId) await linkInServer({ guildId, streamerId, userId: linkedDiscordId, source: existingSub.length ? 'claim' : 'own' }, connection);

        // Invalidate tracking cache for this user
        trackingCache.delete(getCacheKey(guildId, discordUserId, channelId));

        const routing = teamSubscriptionId ? 'team channel' : 'self-promo channel';
        logger.info(`[SelfPromo] Created streamer + subscription → ${routing}`, {
            guildId, platform, canonicalUsername, discordUserId, channelId, teamSubscriptionId
        });

        return true;
    } catch (error) {
        logger.error('[SelfPromo] Error creating streamer/subscription', { error: error.message });
        return false;
    } finally {
        if (connection) connection.release();
    }
}

/**
 * Look up the team_subscription_id for a Discord user in this guild.
 * @returns {number|null}
 */
export async function getTeamSubscriptionId(guildId, discordUserId) {
    try {
        const [rows] = await pool.execute(
            `SELECT sub.team_subscription_id FROM subscriptions sub
             JOIN streamers s ON sub.streamer_id = s.streamer_id
             WHERE sub.guild_id = ? AND ${await linkedUserSql()} = ? AND sub.team_subscription_id IS NOT NULL
             LIMIT 1`,
            [guildId, discordUserId]
        );
        return rows.length > 0 ? rows[0].team_subscription_id : null;
    } catch (error) {
        logger.error('[SelfPromo] Error looking up team subscription', { error: error.message });
        return null;
    }
}

/**
 * Check if a specific platform+username combo already has a subscription in this guild. One that staff removed counts for
 * the 30 days it is kept (core/streamer-departure.js): nothing automatic adds it again, and a member who asks for it is told
 * to ask staff (removed).
 * @returns {{ tracked: boolean, removed: boolean, channelId: string|null }}
 */
export async function isStreamerAlreadyTracked(guildId, platform, platformUserId) {
    try {
        const [rows] = await pool.execute(
            `SELECT COALESCE(sub.announcement_channel_id, ts.announcement_channel_id, gc.announcement_channel_id) AS channel_id, sub.departed_reason
             FROM subscriptions sub
             JOIN streamers s ON sub.streamer_id = s.streamer_id
             LEFT JOIN twitch_teams ts ON sub.team_subscription_id = ts.id
             LEFT JOIN guild_config gc ON sub.guild_id COLLATE utf8mb4_unicode_ci = gc.guild_id COLLATE utf8mb4_unicode_ci
             WHERE sub.guild_id = ? AND s.platform = ? AND s.platform_user_id = ?`,
            [guildId, platform, platformUserId]
        );
        if (rows.length === 0) return { tracked: false, removed: false, channelId: null };
        const onList = rows.find(r => r.departed_reason !== 'manual');
        return { tracked: true, removed: !onList, channelId: (onList || rows[0]).channel_id || null };
    } catch (error) {
        logger.error('[SelfPromo] Error checking if streamer is tracked', { error: error.message });
        return { tracked: false, removed: false, channelId: null };
    }
}

/**
 * Check whether a user is allowed to post/create threads in the self-promo
 * announcement channel. When the announce gate is disabled or the target
 * channel isn't the configured announcement channel, returns {allowed:true}.
 *
 * @param {import('discord.js').Guild} guild
 * @param {string} userId
 * @param {string} channelId - the channel the user tried to post in / created a thread under
 * @returns {Promise<{allowed:boolean, reasons?:string[], deleteUnauthorized?:boolean}>}
 */
export async function checkAnnounceChannelGate(guild, userId, channelId) {
    if (!guild || !userId || !channelId) return { allowed: true };

    const config = await getSelfPromoConfig(guild.id);
    if (!config || !config.announce_gate_enabled) return { allowed: true };
    if (!config.announcement_channel_id || config.announcement_channel_id !== channelId) {
        return { allowed: true };
    }

    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return { allowed: true };

    // Manage Channels bypass — admins can always post
    try {
        if (member.permissions?.has?.('ManageChannels')) return { allowed: true };
    } catch { /* ignore permission-object glitches */ }

    const requiredRoleIds = safeJsonArray(config.announce_required_role_ids, 'announce_required_role_ids');
    const hasRequiredRole = requiredRoleIds.length === 0
        || member.roles.cache.some(r => requiredRoleIds.includes(r.id));

    const minLevel = Number(config.announce_min_level) || 0;
    let userLevel = 0;
    if (minLevel > 0) {
        const lm = guild.client?.levelingManager;
        if (lm?.getUserRank) {
            const rank = await lm.getUserRank(guild.id, userId).catch(() => null);
            userLevel = Number(rank?.level) || 0;
        }
    }
    const meetsLevel = minLevel <= 0 || userLevel >= minLevel;

    if (hasRequiredRole && meetsLevel) return { allowed: true };

    // Unified allowlist / global pause (core/protection-exempt.js logs the skip): their post or thread stays.
    const deleteUnauthorized = config.announce_delete_unauthorized !== 0;
    if (deleteUnauthorized && await protectionHold(member, 'delete', 'Announcement channel rule')) return { allowed: true };

    const reasons = [];
    if (!meetsLevel) {
        reasons.push(`Level **${minLevel}+** required (you are level ${userLevel})${await levelsEarned(guild.client, guild.id) ? '' : `. ${LEVELS_OFF_NOTE}`}`);
    }
    if (!hasRequiredRole) {
        const mentions = requiredRoleIds.map(id => `<@&${id}>`).join(', ');
        reasons.push(`One of these roles is required: ${mentions}`);
    }
    return {
        allowed: false,
        reasons,
        deleteUnauthorized,
    };
}

/**
 * Handle a message in a configured self-promo channel.
 * Config-driven: checks self_promo_config for the message's guild.
 *
 * @param {import('discord.js').Message} message
 * @returns {boolean} true if the message was handled (caller should return)
 */
export async function handleSelfPromoMessage(message) {
    if (!message.guild) return false;

    const guildId = message.guild.id;
    const config = await getSelfPromoConfig(guildId);

    // No config or not enabled — skip
    if (!config) return false;

    // Only handle messages in the configured self-promo channel
    if (message.channel.id !== config.channel_id) return false;

    // From here on, every exit logs — the handler is now committed to this message.
    logger.info('[SelfPromo] entered handler for configured channel', {
        guildId, channelId: message.channel.id, userId: message.author?.id, contentLength: message.content.length
    });

    const member = message.member;
    if (!member) {
        logger.info('[SelfPromo] skipped: no member on message', { guildId, userId: message.author?.id });
        return false;
    }

    // Role whitelist bypass — members wearing any whitelisted role can post
    // freely without URL validation or deletion. See migration 086.
    const whitelistedRoles = safeJsonArray(config.whitelisted_role_ids, 'self_promo whitelisted_role_ids');
    if (whitelistedRoles.length > 0 && member.roles.cache.some(r => whitelistedRoles.includes(r.id))) {
        logger.info('[SelfPromo] skipped: member has whitelisted role', { guildId, userId: member.id });
        return false;
    }

    // `keep_message` makes this a real self-promo channel rather than a signup box: the member's
    // post stays up, and nothing they write is ever deleted. Auto-tracking still happens, but it
    // becomes a silent bonus confirmed by a reaction instead of a vanishing message.
    const keepMessage = !!config.keep_message;

    // Helper to delete the user's message. A no-op when the channel allows self-posting.
    const deleteMessage = async () => {
        if (keepMessage) return;
        await message.delete().catch(err =>
            logger.error('[SelfPromo] Failed to delete message', { error: err.message, userId: member.id })
        );
    };

    // Take down a post that breaks the channel's rule. False when it stays: the unified allowlist or the global pause
    // (core/protection-exempt.js logs the skip). Tidying up after a sign-up that worked is not a protection.
    const removeRuleBreak = async () => {
        if (!keepMessage && await protectionHold(member, 'delete', 'Self-promotion channel')) return false;
        await deleteMessage();
        return true;
    };

    /**
     * Tell the member what happened. A DM is the quietest channel, but DMs are closed often
     * enough that a silent failure would look like the bot ignoring them — so when the DM
     * bounces we say it in-channel instead, and clean that up after a minute.
     */
    const notify = async (text, { react = null } = {}) => {
        if (react) await message.react(react).catch(() => {});
        try {
            await member.send(text);
            return;
        } catch {
            logger.debug('[SelfPromo] DM blocked, replying in channel', { userId: member.id });
        }
        const reply = await message.reply({
            content: text,
            allowedMentions: { repliedUser: false },
        }).catch(() => null);
        if (reply) setTimeout(() => reply.delete().catch(() => {}), 60_000);
    };

    // Parse the URL from the message
    const parsed = parseStreamUrl(message.content);

    if (!parsed) {
        logger.info('[SelfPromo] skipped: no streamer URL parsed', {
            guildId, userId: member.id, deleteInvalid: !!config.delete_invalid,
            contentLength: message.content.length
        });
        // No streaming URL found — delete if configured
        if (config.delete_invalid) {
            await removeRuleBreak();
        }
        return true;
    }

    logger.info('[SelfPromo] URL parsed', {
        guildId, userId: member.id, platform: parsed.platform, username: parsed.username
    });

    // Check if platform is allowed
    const allowedPlatforms = config.allowed_platforms || [];
    if (allowedPlatforms.length > 0 && !allowedPlatforms.includes(parsed.platform)) {
        logger.info('[SelfPromo] skipped: platform not in allowlist', {
            guildId, userId: member.id, platform: parsed.platform, allowed: allowedPlatforms
        });
        if (config.delete_invalid) {
            await removeRuleBreak();
        }
        return true;
    }

    // Auto-subscribe disabled — just delete the message
    if (!config.auto_subscribe) {
        logger.info('[SelfPromo] skipped: auto_subscribe disabled', { guildId, userId: member.id });
        if (config.delete_invalid) {
            await removeRuleBreak();
        }
        return true;
    }

    // Validate the username with the platform API
    const validated = await validatePlatformUser(parsed.platform, parsed.username);
    if (!validated) {
        logger.info('[SelfPromo] skipped: platform validation failed', {
            guildId, userId: member.id, platform: parsed.platform, username: parsed.username
        });
        await removeRuleBreak();
        // The post is allowed to stay, but silently not tracking it would look like the bot
        // ignored them. Instagram and Facebook land here by design (see validatePlatformUser).
        if (keepMessage) {
            const pausedText = pausedPlatformText(parsed.platform);
            await notify(
                pausedText ? `Your post is up. ${pausedText} Post a Twitch, Kick, YouTube or TikTok link and I'll add you to the tracker.`
                    : (parsed.platform === 'instagram' || parsed.platform === 'facebook')
                    ? `Your post is up. Heads-up: I can't track **${parsed.platform === 'instagram' ? 'Instagram' : 'Facebook'}** ` +
                      `go-lives, so it won't be announced automatically. Post a Twitch, Kick, YouTube, ` +
                      `or TikTok link and I'll add you to the tracker.`
                    : `Your post is up, but I couldn't verify **${parsed.username}** on **${parsed.platform}**, ` +
                      `so I haven't added it to the stream tracker. Double-check the link, or ask a moderator.`
            );
        }
        return true;
    }

    logger.info('[SelfPromo] platform validation OK', {
        guildId, userId: member.id, platform: parsed.platform,
        canonicalUsername: validated.canonicalUsername, platformUserId: validated.platformUserId
    });

    // Check if this specific platform+user combo is already tracked
    const { tracked: alreadyTracked, removed: takenOff, channelId: trackedChannelId } = await isStreamerAlreadyTracked(guildId, parsed.platform, validated.platformUserId);
    if (alreadyTracked && !takenOff) {
        logger.info('[SelfPromo] Streamer already tracked, deleting manual post', {
            platform: parsed.platform, username: validated.canonicalUsername, userId: member.id, guildId
        });
        await deleteMessage();

        if (config.dm_on_already_tracked) {
            const channelMention = trackedChannelId ? `<#${trackedChannelId}>` : 'the announcement channel';
            await notify(
                `Your **${parsed.platform}** account **${validated.canonicalUsername}** is already being tracked! ` +
                `The bot automatically posts go-live notifications for you in ${channelMention}.`,
                { react: keepMessage ? '✅' : null }
            );
        }

        return true;
    }

    // Someone boosting another creator — "go watch X, they're live" — is welcome, but it is not
    // self-promo. The post stays and the member is not told off; we simply do not auto-track a
    // channel they have just told us belongs to someone else. This outranks the name-similarity
    // gate below, because an explicit "go follow them" is better evidence than a coincidental
    // name match, and auto-tracking here would link the WRONG Discord account to the streamer.
    if (promotionSubject(message?.content) === 'third-party') {
        logger.info('[SelfPromo] not auto-tracking: message promotes someone else', {
            guildId, userId: member.id, platform: parsed.platform,
            postedChannel: validated.canonicalUsername
        });
        return false;   // leave the message alone, no tracking, no warning
    }

    // Ownership gate — self-promo is for the user's OWN channel only.
    if (!looksLikeOwnedChannel(member, validated.canonicalUsername)) {
        logger.info('[SelfPromo] rejected: channel does not look owned by poster', {
            guildId, userId: member.id, platform: parsed.platform,
            postedChannel: validated.canonicalUsername,
            discordUsername: member.user?.username,
            discordDisplayName: member.displayName
        });
        if (!await removeRuleBreak()) return false;   // it stays, so nobody is told it may not

        // When the channel allows self-posting, a name we cannot verify is not a reason to
        // punish the member — the post stays. We simply do not auto-track a channel we cannot
        // confirm is theirs, and tell them how to get it linked.
        await notify(
            keepMessage
                ? `Your post is up — but I couldn't auto-add **${validated.canonicalUsername}** ` +
                  `(${parsed.platform}) to the stream tracker, because your Discord name doesn't ` +
                  `closely match the channel name, so I can't confirm it's yours. ` +
                  `Ask a moderator to link it and you'll get automatic go-live announcements.`
                : `The **${parsed.platform}** link you posted (\`${validated.canonicalUsername}\`) ` +
                  `doesn't look like your own channel — this channel is for **self**-promotion only, ` +
                  `please don't post other people's stream links here. ` +
                  `If \`${validated.canonicalUsername}\` actually IS yours, ask a moderator to link it ` +
                  `manually (your Discord name doesn't match the channel name closely enough for the ` +
                  `bot to verify automatically).`
        );
        return true;
    }

    // Theirs, but staff took it off the list. Where the post goes away they hear why each time, where it stays once a day.
    if (takenOff) {
        logger.info('[SelfPromo] not added: staff took this streamer off the list', { guildId, userId: member.id, platform: parsed.platform });
        await deleteMessage();
        if (!keepMessage || firstTodayFor(`taken-off:${guildId}:${member.id}`)) {
            await notify(`${keepMessage ? 'Your post is up. ' : ''}${takenOffText(validated.canonicalUsername)}`);
        }
        return true;
    }

    // Determine routing: team member → team channel, non-team → self-promo channel
    const teamId = await getTeamSubscriptionId(guildId, member.id);
    const isTeamMember = teamId !== null;

    // Team members: announcement_channel_id = NULL (falls through to team channel)
    // Non-team: same_channel=1 → signup channel; otherwise the configured
    //          announcement channel (fallback to signup channel if unset).
    const useSeparateAnnounceChannel = !config.same_channel && config.announcement_channel_id;
    const resolvedAnnounceChannelId = useSeparateAnnounceChannel
        ? config.announcement_channel_id
        : config.channel_id;
    const announcementChannelId = isTeamMember ? null : resolvedAnnounceChannelId;

    // Create the streamer + subscription
    const created = await createStreamerAndSubscription(
        guildId,
        parsed.platform,
        validated.platformUserId,
        validated.canonicalUsername,
        member.id,
        announcementChannelId,
        isTeamMember ? teamId : null
    );

    logger.info('[SelfPromo] createStreamerAndSubscription returned', {
        guildId, userId: member.id, platform: parsed.platform,
        canonicalUsername: validated.canonicalUsername, created, isTeamMember,
        announcementChannelId
    });

    // Signup-box mode deletes the post now that the subscription exists. In self-posting mode
    // this is a no-op and the promo stays up.
    await deleteMessage();

    if (!created) {
        logger.error('[SelfPromo] subscription was NOT created', {
            guildId, userId: member.id, platform: parsed.platform, username: validated.canonicalUsername
        });
        // Never claim success we did not achieve.
        await notify(
            `Something went wrong adding **${validated.canonicalUsername}** (${parsed.platform}) to the ` +
            `stream tracker. Please let a moderator know.`
        );
        return true;
    }

    if (config.dm_on_track) {
        // Team members route to the team's channel, which is resolved later and is not a value
        // we hold here — so name it rather than render a bogus <#null> mention.
        const announceMention = announcementChannelId
            ? `<#${announcementChannelId}>`
            : "your team's announcement channel";
        await notify(
            keepMessage
                ? `You're all set — **${validated.canonicalUsername}** (${parsed.platform}) has been added ` +
                  `to the stream tracker. When you go live, I'll announce it in ${announceMention} automatically. ` +
                  `Your post stays up, and you're welcome to keep promoting yourself here.`
                : `Your **${parsed.platform}** stream link has been received! ` +
                  `You've been automatically added to our stream tracker in ${announceMention}. ` +
                  `When you go live, the bot will post a notification for you automatically. ` +
                  `No need to post manually anymore!`,
            { react: keepMessage ? '✅' : null }
        );
    }

    return true;
}

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidateSelfPromoConfig(...args) { const r = invalidateSelfPromoConfigInProcess(...args); publishInvalidate('core/self-promo-handler.js#invalidateSelfPromoConfig', args); return r; }
registerInvalidator('core/self-promo-handler.js#invalidateSelfPromoConfig', invalidateSelfPromoConfigInProcess);
