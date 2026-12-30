import { registerInvalidator, publishInvalidate } from './cache-bus.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { isSnowflake } from './streamer-departure.js';
import { getStreamEndDefaults } from './stream-end-defaults.js';
import { findBlockedStreamer } from './streamer-blocklist.js';
import { linkedUserSql, linkInServer, signedInAccounts } from './streamer-links.js';

// In-memory config cache per guild
const configCache = new Map();
const CONFIG_CACHE_TTL = 5 * 60 * 1000; // 5 minutes

/**
 * Get community support config for a guild (cached)
 */
export async function getConfig(guildId) {
    const cached = configCache.get(guildId);
    if (cached && Date.now() - cached.ts < CONFIG_CACHE_TTL) return cached.data;

    const [rows] = await pool.execute(
        'SELECT * FROM community_support_config WHERE guild_id = ? AND enabled = 1',
        [guildId]
    );

    const config = rows[0] || null;
    configCache.set(guildId, { data: config, ts: Date.now() });
    return config;
}

/**
 * Invalidate config cache for a guild
 */
function invalidateConfigInProcess(guildId) {
    configCache.delete(guildId);
}

/**
 * Generate candidate Twitch usernames from a raw name string.
 * Strips common suffixes (ttv, tv) and cleans non-Twitch characters.
 * @param {string} rawName
 * @returns {string[]} Array of unique valid Twitch username candidates (lowercase)
 */
export function generateCandidateUsernames(rawName) {
    if (!rawName || typeof rawName !== 'string') return [];

    const candidates = [];
    const seen = new Set();
    const base = rawName.toLowerCase().trim();

    // Clean non-Twitch characters (Twitch allows a-z, 0-9, _)
    const cleaned = base.replace(/[^a-z0-9_]/g, '').replace(/^_+|_+$/g, '');
    if (cleaned.length >= 4 && cleaned.length <= 25 && !seen.has(cleaned)) {
        candidates.push(cleaned); // Exact cleaned name is highest priority
        seen.add(cleaned);
    }

    // Only strip explicit TTV-style suffixes: _ttv, .ttv, ttv (NOT plain "tv")
    // This prevents "miketv" -> "mike" which is a different person
    const ttvPattern = /[_.]?ttv$/i;
    const stripped = cleaned.replace(ttvPattern, '').replace(/^_+|_+$/g, '');
    if (stripped !== cleaned && stripped.length >= 4 && stripped.length <= 25 && /^[a-z0-9_]+$/.test(stripped) && !seen.has(stripped)) {
        candidates.push(stripped);
        seen.add(stripped);
    }

    return candidates; // Ordered: exact first, then variant
}

/**
 * Find the best Twitch account match from multiple name sources.
 * Batch-checks all candidates via getTwitchUsers, prefers affiliate/partner.
 * Optionally caches the result in community_twitch_links.
 * @param {string[]} nameSources - Array of raw name strings (username, displayName, globalName)
 * @param {string} guildId
 * @param {string|null} discordUserId - If provided, caches the Discord→Twitch link
 * @returns {Promise<{ isAffiliate: boolean, twitchId: string, canonicalUsername: string }|null>}
 */
export async function findBestTwitchMatch(nameSources, guildId, discordUserId = null) {
    // Generate candidates per source, maintaining priority order.
    // nameSources is ordered by priority: [username, nickname, globalName]
    // Within each source, generateCandidateUsernames returns [exact, stripped_variant]
    // We try candidates in strict priority order — first valid Twitch match wins.
    // This prevents a nickname-derived candidate from overriding the actual username match.
    const orderedCandidates = [];
    const seen = new Set();
    for (const source of nameSources) {
        if (!source) continue;
        for (const candidate of generateCandidateUsernames(source)) {
            if (!seen.has(candidate)) {
                orderedCandidates.push(candidate);
                seen.add(candidate);
            }
        }
    }

    if (orderedCandidates.length === 0) return null;

    try {
        // Batch API call for efficiency — get all Twitch users in one request
        const { getTwitchUsers } = await import('../utils/platforms/twitch-api.js');
        const users = await getTwitchUsers(orderedCandidates);

        if (!users || users.length === 0) return null;

        // Build lookup map: lowercase login → Twitch user data
        const userMap = new Map();
        for (const user of users) {
            userMap.set(user.login.toLowerCase(), user);
        }

        // Walk candidates in priority order — first match wins (accuracy over affiliate status)
        let bestMatch = null;
        for (const candidate of orderedCandidates) {
            const user = userMap.get(candidate);
            if (user) {
                const isAffiliate = user.broadcaster_type === 'affiliate' || user.broadcaster_type === 'partner';
                bestMatch = { isAffiliate, twitchId: user.id, canonicalUsername: user.login };
                break; // First match in priority order is the most accurate
            }
        }

        if (!bestMatch) return null;

        // Cache the affiliate lookup under the Twitch id ONLY — never under discordUserId.
        //
        // This match is a *guess*: it is the first candidate login derived from a Discord
        // display name that happens to exist on Twitch. Nothing here proves the account
        // belongs to that Discord user, and dormant accounts squatting a common handle are
        // everywhere — binding one to a member permanently pinned real streamers to
        // non-affiliate (their actual channel was a variant like `<name>_` or `<name>52`).
        // Discord→Twitch identity may only be written by writers that actually verify
        // ownership: the OAuth link flow, the streamers/subscriptions table, presence.
        await pool.execute(
            `INSERT INTO community_twitch_links (guild_id, discord_user_id, twitch_username, twitch_user_id, is_affiliate, affiliate_checked_at, last_checked)
             VALUES (?, ?, ?, ?, ?, NOW(), NOW())
             ON DUPLICATE KEY UPDATE is_affiliate = ?, twitch_username = ?, twitch_user_id = ?, affiliate_checked_at = NOW(), last_checked = NOW()`,
            [guildId, `tw:${bestMatch.twitchId}`, bestMatch.canonicalUsername, bestMatch.twitchId, bestMatch.isAffiliate ? 1 : 0,
             bestMatch.isAffiliate ? 1 : 0, bestMatch.canonicalUsername, bestMatch.twitchId]
        );

        logger.info(`[CommunitySupport] findBestTwitchMatch: candidates=[${orderedCandidates.join(',')}] → ${bestMatch.canonicalUsername} (affiliate=${bestMatch.isAffiliate})`);

        // Surface unverified guesses so a human can confirm or correct the handle.
        // scripts/list-unverified-support-targets.mjs reports these.
        if (discordUserId) {
            logger.warn(`[CommunitySupport] UNVERIFIED MATCH — guessed Twitch '${bestMatch.canonicalUsername}' for Discord ${discordUserId} from name candidates; NOT binding as identity`, {
                guildId, discordUserId, guessedLogin: bestMatch.canonicalUsername,
                twitchId: bestMatch.twitchId, isAffiliate: bestMatch.isAffiliate,
                candidates: orderedCandidates.join(','), category: 'community-support-unverified'
            });
        }
        return bestMatch;
    } catch (error) {
        logger.warn(`[CommunitySupport] findBestTwitchMatch failed for candidates [${orderedCandidates.join(',')}]:`, {
            error: error.message
        });
        return null;
    }
}

/**
 * Extract Twitch usernames from a message.
 * Handles: twitch.tv/username, @username, plain usernames, URLs
 * @returns {{ username: string, fromUrl: boolean }[]}
 */
export function extractTwitchUsernames(content) {
    const results = [];
    const seen = new Set();

    // Match twitch.tv/username links (most reliable signal)
    const twitchLinkRegex = /(?:https?:\/\/)?(?:www\.)?twitch\.tv\/([a-zA-Z0-9_]{4,25})/gi;
    let match;
    while ((match = twitchLinkRegex.exec(content)) !== null) {
        const name = match[1].toLowerCase();
        if (!seen.has(name)) {
            seen.add(name);
            results.push({ username: name, fromUrl: true });
        }
    }

    // If we found links, return those
    if (results.length > 0) return results;

    // Only extract @-prefixed usernames (explicit intent to reference someone)
    // This avoids false positives from casual conversation words
    const atMentionRegex = /(?:^|\s)@([a-zA-Z0-9_]{4,25})(?:\s|$|[.,!?])/g;
    while ((match = atMentionRegex.exec(content)) !== null) {
        const name = match[1].toLowerCase();
        // Skip common words that might follow @
        if (!['everyone', 'here', 'channel'].includes(name) && !seen.has(name)) {
            seen.add(name);
            results.push({ username: name, fromUrl: false });
        }
    }

    return results;
}

/**
 * Check if a Twitch user is an affiliate or partner.
 * Uses cache from community_twitch_links, falls back to Twitch API.
 * @returns {{ isAffiliate: boolean, twitchId: string|null, canonicalUsername: string }}
 */
export async function checkAffiliateStatus(guildId, twitchUsername) {
    const cleanName = twitchUsername.toLowerCase();

    // Check DB cache first (refreshes every 24 hours).
    // Freshness comes from affiliate_checked_at, NOT last_checked: identity writers
    // (presenceUpdate, dashboard link flows) bump last_checked on every go-live while
    // leaving is_affiliate at its DEFAULT 0, which used to make an unverified 0 look
    // freshly verified forever. affiliate_checked_at is only set once we've actually
    // read broadcaster_type from Twitch.
    const [cached] = await pool.execute(
        `SELECT is_affiliate, twitch_user_id, affiliate_checked_at FROM community_twitch_links
         WHERE guild_id = ? AND twitch_username = ?`,
        [guildId, cleanName]
    );

    const verified = cached.length > 0 && cached[0].affiliate_checked_at !== null;

    if (verified) {
        const age = Date.now() - new Date(cached[0].affiliate_checked_at).getTime();
        if (age < 24 * 60 * 60 * 1000) { // Less than 24 hours old
            return { isAffiliate: !!cached[0].is_affiliate, twitchId: cached[0].twitch_user_id || null, canonicalUsername: cleanName };
        }
    }

    // Call Twitch API
    try {
        const { getTwitchUser } = await import('../utils/platforms/twitch-api.js');
        const user = await getTwitchUser(cleanName);

        if (!user) {
            // getTwitchUser returns null for both "not found" AND API errors.
            // If we have a stale but genuinely verified entry, trust it over assuming
            // non-affiliate. An unverified row is just the DEFAULT 0 placeholder and
            // says nothing about broadcaster_type, so it must not be used as evidence.
            if (verified) {
                logger.info(`[CommunitySupport] Twitch API returned null for ${cleanName}, using stale cache: affiliate=${cached[0].is_affiliate}`);
                return { isAffiliate: !!cached[0].is_affiliate, twitchId: cached[0].twitch_user_id || null, canonicalUsername: cleanName };
            }
            logger.debug(`[CommunitySupport] Twitch user not found (no cache): ${cleanName}`);
            return { isAffiliate: false, twitchId: null, canonicalUsername: cleanName };
        }

        const isAffiliate = user.broadcaster_type === 'affiliate' || user.broadcaster_type === 'partner';
        const twitchId = user.id;
        const canonicalUsername = user.login;

        // Correct the real rows for this username FIRST. This used to be gated on
        // twitch_user_id differing, but the identity writers already store the correct
        // id — so the gate was almost always false and the poisoned is_affiliate = 0
        // survived every check.
        await pool.execute(
            `UPDATE community_twitch_links
             SET is_affiliate = ?, twitch_user_id = ?, affiliate_checked_at = NOW(), last_checked = NOW()
             WHERE guild_id = ? AND twitch_username IN (?, ?)`,
            [isAffiliate ? 1 : 0, twitchId, guildId, cleanName, canonicalUsername]
        );

        // No Discord user is linked to this Twitch account yet, so park the verified
        // result on a row keyed by the Twitch id. Keying it on a literal 'api_lookup'
        // gave the whole guild ONE cache slot (PK is guild_id + discord_user_id) that
        // every subsequent lookup overwrote.
        const [linked] = await pool.execute(
            `SELECT 1 FROM community_twitch_links
             WHERE guild_id = ? AND twitch_username IN (?, ?) LIMIT 1`,
            [guildId, cleanName, canonicalUsername]
        );
        if (linked.length === 0) {
            await pool.execute(
                `INSERT INTO community_twitch_links (guild_id, discord_user_id, twitch_username, twitch_user_id, is_affiliate, affiliate_checked_at, last_checked)
                 VALUES (?, ?, ?, ?, ?, NOW(), NOW())
                 ON DUPLICATE KEY UPDATE is_affiliate = ?, twitch_username = ?, twitch_user_id = ?, affiliate_checked_at = NOW(), last_checked = NOW()`,
                [guildId, `tw:${twitchId}`, canonicalUsername, twitchId, isAffiliate ? 1 : 0,
                 isAffiliate ? 1 : 0, canonicalUsername, twitchId]
            );
        }

        return { isAffiliate, twitchId, canonicalUsername };
    } catch (error) {
        logger.warn(`[CommunitySupport] Failed to check affiliate status for ${cleanName}:`, {
            error: error.message
        });
        // If API fails but we have a stale *verified* entry, use it instead of defaulting to false
        if (verified) {
            logger.info(`[CommunitySupport] Using stale cache for ${cleanName}: affiliate=${cached[0].is_affiliate}`);
            return { isAffiliate: !!cached[0].is_affiliate, twitchId: cached[0].twitch_user_id || null, canonicalUsername: cleanName };
        }
        return { isAffiliate: false, twitchId: null, canonicalUsername: cleanName };
    }
}

/**
 * Try to resolve a Discord user to their Twitch username and ID.
 * Checks: the streamers this server follows, the account they signed in to, community_twitch_links
 * @returns {{ username: string, twitchId: string|null, linkSource?: string }|null}  linkSource: how a
 *   community_twitch_links row came about
 */
/** `lookOnly`: a link that is too old counts as none and stays where it is, for a preview of the summary. */
export async function resolveTwitchUsername(guildId, discordUserId, { lookOnly = false } = {}) {
    // What this server itself says about its streamers comes first (core/streamer-links.js), then a
    // sign-in of their own, which counts everywhere. A link made in another server does not.
    const [streamers] = await pool.execute(
        `SELECT s.username, s.platform_user_id FROM streamers s
         JOIN subscriptions sub ON s.streamer_id = sub.streamer_id
         WHERE sub.guild_id = ? AND ${await linkedUserSql()} = ? AND s.platform = 'twitch'
         LIMIT 1`,
        [guildId, discordUserId]
    );
    if (streamers.length > 0) return { username: streamers[0].username, twitchId: streamers[0].platform_user_id || null };

    const signedIn = [...(await signedInAccounts()).values()].find(a => a.platform === 'twitch' && a.userId === String(discordUserId));
    if (signedIn) {
        const [[known]] = await pool.execute("SELECT username FROM streamers WHERE platform = 'twitch' AND platform_user_id = ? LIMIT 1", [signedIn.accountId]);
        if (known) return { username: known.username, twitchId: signedIn.accountId };
    }

    // Fall back to auto-resolved cache (less reliable, expires after 7 days)
    const [links] = await pool.execute(
        'SELECT twitch_username, twitch_user_id, link_source, last_checked FROM community_twitch_links WHERE guild_id = ? AND discord_user_id = ?',
        [guildId, discordUserId]
    );
    if (links.length > 0) {
        const age = Date.now() - new Date(links[0].last_checked).getTime();
        if (age < 7 * 24 * 60 * 60 * 1000) {
            return { username: links[0].twitch_username, twitchId: links[0].twitch_user_id || null, linkSource: links[0].link_source };
        }
        if (lookOnly) return null;
        // Stale — delete so it gets re-resolved via findBestTwitchMatch
        await pool.execute(
            'DELETE FROM community_twitch_links WHERE guild_id = ? AND discord_user_id = ?',
            [guildId, discordUserId]
        );
        logger.info(`[CommunitySupport] Expired stale twitch link cache for discord user ${discordUserId}`);
    }

    return null;
}

/**
 * Record a support/raid entry and award points
 */
export async function recordEntry(guildId, userId, entryType, targetUsername, isAffiliate, messageId, channelId, config, targetTwitchId = null) {
    const now = new Date();
    const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    // Prevent duplicate entries for the same message + target
    const [existing] = await pool.execute(
        'SELECT id FROM community_support_entries WHERE guild_id = ? AND message_id = ? AND target_username = ? LIMIT 1',
        [guildId, messageId, targetUsername]
    );
    if (existing.length > 0) {
        logger.debug(`[CommunitySupport] Skipping duplicate: ${userId} -> ${targetUsername} (message ${messageId})`);
        return 0;
    }

    let points;
    if (entryType === 'raid') {
        points = isAffiliate ? config.raid_affiliate_points : config.raid_non_affiliate_points;
    } else {
        points = config.support_points;
    }

    await pool.execute(
        `INSERT INTO community_support_entries
         (guild_id, user_id, entry_type, target_username, target_twitch_id, target_is_affiliate, points_awarded, message_id, channel_id, month_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [guildId, userId, entryType, targetUsername, targetTwitchId, isAffiliate ? 1 : 0, points, messageId, channelId, monthKey]
    );

    logger.info(`[CommunitySupport] Recorded ${entryType}: ${userId} -> ${targetUsername} (${isAffiliate ? 'affiliate' : 'non-affiliate'}, ${points}pts)`);
    return points;
}

/**
 * A streamer is an affiliate after all, or is not: their raids so far get the points this server gives for that.
 * Returns how many entries changed.
 */
export async function repointRaids(guildId, username, isAffiliate, { db = pool } = {}) {
    const [[config]] = await db.execute('SELECT raid_affiliate_points, raid_non_affiliate_points FROM community_support_config WHERE guild_id = ?', [guildId]);
    if (!config) return 0;
    const [r] = await db.execute(
        "UPDATE community_support_entries SET points_awarded = ? WHERE guild_id = ? AND LOWER(target_username) = ? AND entry_type = 'raid' AND target_is_affiliate = ?",
        [isAffiliate ? config.raid_affiliate_points : config.raid_non_affiliate_points, guildId, String(username).toLowerCase(), isAffiliate ? 0 : 1]);
    return r.affectedRows;
}

/**
 * Get leaderboard for current or specified month
 */
export async function getLeaderboard(guildId, monthKey = null, limit = 10) {
    if (!monthKey) {
        const now = new Date();
        monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }

    const [rows] = await pool.execute(
        `SELECT user_id, SUM(points_awarded) as total_points,
                COUNT(*) as total_entries,
                SUM(CASE WHEN entry_type = 'raid' THEN 1 ELSE 0 END) as raid_count,
                SUM(CASE WHEN entry_type = 'support' THEN 1 ELSE 0 END) as support_count
         FROM community_support_entries
         WHERE guild_id = ? AND month_key = ?
         GROUP BY user_id
         ORDER BY total_points DESC
         LIMIT ?`,
        [guildId, monthKey, limit]
    );

    return rows;
}

/**
 * Get a user's stats for the current month
 */
export async function getUserStats(guildId, userId, monthKey = null) {
    if (!monthKey) {
        const now = new Date();
        monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    }

    const [rows] = await pool.execute(
        `SELECT SUM(points_awarded) as total_points,
                COUNT(*) as total_entries,
                SUM(CASE WHEN entry_type = 'raid' THEN 1 ELSE 0 END) as raid_count,
                SUM(CASE WHEN entry_type = 'support' THEN 1 ELSE 0 END) as support_count
         FROM community_support_entries
         WHERE guild_id = ? AND user_id = ? AND month_key = ?`,
        [guildId, userId, monthKey]
    );

    return rows[0] || { total_points: 0, total_entries: 0, raid_count: 0, support_count: 0 };
}

/**
 * Monthly rotation: tally top 10 and add to shoutout system
 */
export async function performMonthlyRotation(guildId, client) {
    const now = new Date();
    // Get LAST month's key (we rotate at start of new month)
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const monthKey = `${lastMonth.getFullYear()}-${String(lastMonth.getMonth() + 1).padStart(2, '0')}`;

    // Check if rotation already done for this month
    const [existing] = await pool.execute(
        'SELECT id FROM community_support_shoutouts WHERE guild_id = ? AND month_key = ?',
        [guildId, monthKey]
    );

    if (existing.length > 0) {
        logger.debug(`[CommunitySupport] Monthly rotation already done for ${monthKey}`);
        return null;
    }

    const config = await getConfig(guildId);
    if (!config) return null;

    // Get top 10 from last month
    const leaderboard = await getLeaderboard(guildId, monthKey, 10);

    if (leaderboard.length === 0) {
        logger.info(`[CommunitySupport] No entries for ${monthKey}, skipping rotation`);
        return null;
    }

    // Active until end of current month
    const activeUntil = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    const activeUntilStr = activeUntil.toISOString().slice(0, 10);

    const shoutoutEntries = [];

    for (let i = 0; i < leaderboard.length; i++) {
        const entry = leaderboard[i];
        const resolved = await resolveTwitchUsername(guildId, entry.user_id);
        let twitchUsername = resolved ? resolved.username : null;

        // On the server's blocked streamers list (core/streamer-blocklist.js): they keep their rank on the
        // leaderboard, but their stream is not added to the shoutout channel and their name is not posted.
        if (twitchUsername && await findBlockedStreamer(guildId, {
            platform: 'twitch', platformUserId: resolved.twitchId || null, username: twitchUsername,
        })) {
            logger.info(`[CommunitySupport] Rotation ${monthKey}: rank ${i + 1} is on the blocked streamers list; no shoutout`, { guildId });
            twitchUsername = null;
        }

        let streamerId = null;
        let made = null;

        // If we have a Twitch username, ensure they're in the streaming system
        if (twitchUsername && config.shoutout_channel_id) {
            ({ streamerId, made } = await ensureStreamerSubscription(
                guildId, entry.user_id, twitchUsername, config.shoutout_channel_id, resolved.linkSource
            ));
        }

        const [round] = await pool.execute(
            `INSERT INTO community_support_shoutouts
             (guild_id, user_id, twitch_username, total_points, rank_position, month_key, active_until, streamer_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [guildId, entry.user_id, twitchUsername, entry.total_points, i + 1, monthKey, activeUntilStr, streamerId]
        );
        // The alert this round made, so that this one and no other ends with it (cleanupExpiredShoutouts).
        if (made) {
            await pool.execute('UPDATE community_support_shoutouts SET made_subscription_id = ? WHERE id = ?', [made, round.insertId])
                .catch(e => logger.warn(`[CommunitySupport] The alert of rank ${i + 1} will not end by itself: ${e.message}`, { guildId }));
        }

        shoutoutEntries.push({
            userId: entry.user_id,
            twitchUsername,
            totalPoints: entry.total_points,
            rank: i + 1
        });
    }

    logger.info(`[CommunitySupport] Monthly rotation complete for ${monthKey}: ${shoutoutEntries.length} users`);
    return shoutoutEntries;
}

/**
 * Ensure a user is subscribed as a streamer in the shoutout channel
 * @returns {Promise<{ streamerId: number|null, made: number|null }>} made: the subscription this call created, null when there was one
 */
async function ensureStreamerSubscription(guildId, discordUserId, twitchUsername, channelId, linkSource = null) {
    let made = null;
    try {
        const { getTwitchUser } = await import('../utils/platforms/twitch-api.js');
        const twitchUser = await getTwitchUser(twitchUsername);
        if (!twitchUser) return { streamerId: null, made };

        // Check if streamer already exists
        const [existing] = await pool.execute(
            'SELECT streamer_id FROM streamers WHERE platform = ? AND platform_user_id = ?',
            ['twitch', twitchUser.id]
        );

        /*
         * A Discord USERNAME reaching this column is not hypothetical — two rows carried the literal
         * string 'riverstone242', which made every membership check on them fail with 400/50035 forever.
         * Coerced to NULL rather than thrown, so the subscription is still created; it is simply
         * unlinked, and honestly so, instead of carrying an id that can never resolve.
         */
        const linkedDiscordId = isSnowflake(String(discordUserId ?? '')) ? String(discordUserId) : null;
        if (discordUserId && !linkedDiscordId) {
            logger.warn(`[CommunitySupport] refusing non-snowflake discord_user_id ${JSON.stringify(discordUserId)} for twitch/${twitchUser.login}`);
        }

        let streamerId;
        if (existing.length > 0) {
            streamerId = existing[0].streamer_id;
            // Update the profile image if not already set
            await pool.execute(
                `UPDATE streamers SET profile_image_url = COALESCE(profile_image_url, ?)
                 WHERE streamer_id = ?`,
                [twitchUser.profile_image_url || null, streamerId]
            );
        } else {
            const [result] = await pool.execute(
                `INSERT INTO streamers (platform, platform_user_id, username, profile_image_url)
                 VALUES ('twitch', ?, ?, ?)`,
                [twitchUser.id, twitchUser.login, twitchUser.profile_image_url || null]
            );
            streamerId = result.insertId;
        }

        // Check if subscription exists for this guild
        const [existingSub] = await pool.execute(
            'SELECT subscription_id FROM subscriptions WHERE guild_id = ? AND streamer_id = ?',
            [guildId, streamerId]
        );

        if (existingSub.length === 0) {
            const streamEnd = await getStreamEndDefaults(guildId);
            const [inserted] = await pool.execute(
                // 'external': a community-support shoutout promotes a streamer the members raid
                // and support. Their own server membership is not what the tracking rests on.
                `INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, delete_on_end, edit_on_end, tracking_origin)
                 VALUES (?, ?, ?, ?, ?, 'external')`,
                [guildId, streamerId, channelId, streamEnd.delete_on_end, streamEnd.edit_on_end]
            );
            made = inserted.insertId || null;
            logger.info(`[CommunitySupport] Added streamer subscription: ${twitchUsername} -> channel ${channelId}`);
        }
        // Whose stream it is, for this server only (core/streamer-links.js).
        if (linkedDiscordId) {
            const source = linkSource === 'presence' ? 'seen' : linkSource === 'admin' || linkSource === 'confirmed' ? 'staff' : 'name';
            await linkInServer({ guildId, streamerId, userId: linkedDiscordId, source });
        }

        return { streamerId, made };
    } catch (error) {
        logger.warn(`[CommunitySupport] Failed to ensure streamer subscription for ${twitchUsername}:`, {
            error: error.message
        });
        return { streamerId: null, made };
    }
}

/**
 * The streamers whose alert the old clean-up took (see cleanupExpiredShoutouts) and nobody has added again. The page says that they can come
 * back and stay; nobody gets a message. The rows keep no trace of who had added them. Until 1 April 2027, then the line has said it long enough.
 */
export async function supportersToAddAgain(guildId, now = Date.now()) {
    if (now >= Date.parse('2027-04-01')) return [];
    const [rows] = await pool.execute(
        `SELECT DISTINCT s.username FROM community_support_shoutouts cs JOIN streamers s ON s.streamer_id = cs.streamer_id
           LEFT JOIN subscriptions sub ON sub.guild_id = cs.guild_id AND sub.streamer_id = cs.streamer_id
          WHERE cs.guild_id = ? AND cs.active_until < '2026-12-29' AND sub.subscription_id IS NULL ORDER BY s.username`, [String(guildId)]);
    return rows.map((r) => r.username);
}

/**
 * End the alerts of rounds that are over (called before every rotation, also at each start). Only the alert a round made itself,
 * and only once: until 2026-12-29 every alert of anybody who had ever been a top supporter was deleted at each start, also those
 * staff had set up. A permanent alert stays.
 */
export async function cleanupExpiredShoutouts(guildId) {
    const today = new Date().toISOString().slice(0, 10);

    let expired;
    try {
        [expired] = await pool.execute(
            `SELECT id, streamer_id, made_subscription_id FROM community_support_shoutouts
             WHERE guild_id = ? AND active_until < ? AND made_subscription_id IS NOT NULL`,
            [guildId, today]
        );
    } catch (error) {
        if (error.code === 'ER_BAD_FIELD_ERROR') return; // before migration 631 nobody knows which alerts a round made
        throw error;
    }

    for (const round of expired) {
        const [removed] = await pool.execute(
            'DELETE FROM subscriptions WHERE subscription_id = ? AND guild_id = ? AND permanent = 0',
            [round.made_subscription_id, guildId]
        );
        await pool.execute('UPDATE community_support_shoutouts SET made_subscription_id = NULL WHERE id = ?', [round.id]);
        if (removed.affectedRows) logger.info(`[CommunitySupport] Removed expired shoutout subscription: streamer ${round.streamer_id}`, { guildId });
    }
}

export default {
    getConfig, invalidateConfig, extractTwitchUsernames,
    checkAffiliateStatus, resolveTwitchUsername, recordEntry,
    getLeaderboard, getUserStats, performMonthlyRotation, supportersToAddAgain, cleanupExpiredShoutouts,
    generateCandidateUsernames, findBestTwitchMatch
};

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidateConfig(...args) { const r = invalidateConfigInProcess(...args); publishInvalidate('core/community-support-manager.js#invalidateConfig', args); return r; }
registerInvalidator('core/community-support-manager.js#invalidateConfig', invalidateConfigInProcess);
