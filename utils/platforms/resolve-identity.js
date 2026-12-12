// Resolve a platform identity from a user-supplied username.
// Returns { platformUserId, canonicalUsername, profileImageUrl } or null if the
// platform user does not exist / is not reachable via the provider's API.
//
// Goal: never persist a `temp_...` placeholder ID. If we can't resolve a real
// stable ID at add-time, the caller should reject the add with a clean error so
// the user knows they typed the wrong name, rather than letting a phantom row
// rot in the streamers table and produce the HolyDabRip/lepoor class of bug.
import logger from '../logger.js';

export async function resolveStreamerIdentity(platform, usernameRaw) {
    const clean = String(usernameRaw || '').trim().replace(/^@/, '');
    if (!clean) return null;

    try {
        switch (platform) {
            case 'twitch': {
                const { getTwitchUser } = await import('./twitch.js');
                const u = await getTwitchUser(clean);
                if (!u?.id) return null;
                return {
                    platformUserId: String(u.id),
                    canonicalUsername: u.login || clean,
                    profileImageUrl: u.profile_image_url || null,
                };
            }
            case 'kick': {
                const kickApi = await import('./kick.js');
                const u = await kickApi.getKickUser(clean);
                if (!u?.user?.id) return null;
                return {
                    platformUserId: String(u.user.id),
                    canonicalUsername: u.user.username || clean,
                    profileImageUrl: u.user.profile_pic || null,
                };
            }
            case 'tiktok': {
                const { getUserProfile } = await import('./tiktok.js');
                const u = await getUserProfile(clean).catch(() => null);
                if (!u) return null;
                const id = u.id || u.user_id || u.uid || null;
                if (!id) return null;
                // tiktok.js getUserProfile returns uniqueId / avatarUrl (the snake_case names are other sources').
                return {
                    platformUserId: String(id),
                    canonicalUsername: u.uniqueId || u.unique_id || u.username || clean,
                    profileImageUrl: u.avatarUrl || u.avatar_url || u.avatarThumb || null,
                };
            }
            case 'youtube':
                // YouTube "username" from dashboard is already expected to be the channel ID
                // (starts with UC…). Channel IDs are the stable identifier on YouTube.
                return {
                    platformUserId: clean,
                    canonicalUsername: clean,
                    profileImageUrl: null,
                };
            case 'facebook':
                // Facebook doesn't expose a cheap username→id resolver in the current
                // utility set. Treat username as both id and display name. Not ideal for
                // rename tracking, but no worse than previous behavior and still avoids the
                // `temp_…` placeholder pattern.
                return {
                    platformUserId: clean,
                    canonicalUsername: clean,
                    profileImageUrl: null,
                };
            case 'rumble': {
                // No public id API: the channel grid's canonical name is the identity, exactly as
                // /rumble stores it. null when the channel does not exist.
                const { validateUser } = await import('./rumble.js');
                const u = await validateUser(clean);
                return u ? { ...u, profileImageUrl: null } : null;
            }
            default:
                return null;
        }
    } catch (err) {
        logger.error(`[resolveStreamerIdentity] error for ${platform}:${clean}: ${err.message}`);
        return null;
    }
}

// Upsert a streamer row by real platform_user_id. Handles three cases:
//   (a) row already exists for (platform, platform_user_id) — update username + discord link
//   (b) no match by ID, but a legacy row exists with the same username (possibly temp_-prefixed) — upgrade it
//   (c) no match at all — insert fresh
// Returns the streamer_id.
export async function upsertStreamerByIdentity(pool, platform, identity, discordUserId) {
    const { platformUserId, canonicalUsername, profileImageUrl } = identity;

    const [byId] = await pool.execute(
        'SELECT streamer_id FROM streamers WHERE platform = ? AND platform_user_id = ?',
        [platform, platformUserId]
    );
    if (byId.length > 0) {
        const id = byId[0].streamer_id;
        await pool.execute(
            `UPDATE streamers SET
                username = ?,
                discord_user_id = COALESCE(?, discord_user_id),
                profile_image_url = COALESCE(?, profile_image_url)
             WHERE streamer_id = ?`,
            [canonicalUsername, discordUserId || null, profileImageUrl || null, id]
        );
        return id;
    }

    // Legacy upgrade path: find by username and patch the platform_user_id.
    const [byName] = await pool.execute(
        'SELECT streamer_id, platform_user_id FROM streamers WHERE platform = ? AND LOWER(username) = LOWER(?)',
        [platform, canonicalUsername]
    );
    if (byName.length > 0) {
        const id = byName[0].streamer_id;
        await pool.execute(
            `UPDATE streamers SET
                platform_user_id = ?,
                username = ?,
                discord_user_id = COALESCE(?, discord_user_id),
                profile_image_url = COALESCE(?, profile_image_url)
             WHERE streamer_id = ?`,
            [platformUserId, canonicalUsername, discordUserId || null, profileImageUrl || null, id]
        );
        if (byName[0].platform_user_id?.startsWith?.('temp_')) {
            logger.info(`[upsertStreamerByIdentity] upgraded temp_ placeholder on streamer ${id} → ${platform}:${platformUserId}`);
        }
        return id;
    }

    const [ins] = await pool.execute(
        'INSERT INTO streamers (platform, platform_user_id, username, discord_user_id, profile_image_url) VALUES (?, ?, ?, ?, ?)',
        [platform, platformUserId, canonicalUsername, discordUserId || null, profileImageUrl || null]
    );
    return ins.insertId;
}

// A streamer changed their name on a platform (2026-12-11: Crispy's TikTok laurencrispy → crispy18live). The streamers
// row is shared by every server that follows the account, so it is renamed in place only when the new name resolves to
// the SAME platform user id: the account renamed, and every server should follow the new name. A name that belongs to a
// different account (or a platform with no stable id to compare) is refused: that is a different streamer, added with
// "Add a platform", so one server can never repoint another server's alerts. Twitch renames are also picked up nightly
// by jobs/twitch-identity-sync.js.
//
// renameSubscriptionAccount(pool, { guildId, subscriptionId, username, resolve? })
//   → { ok: true, unchanged?, platform, from, to }
//   | { ok: false, status, code: 'not_found'|'bad_name'|'no_account'|'different_account'|'name_taken', error }
const NAME = /^[A-Za-z0-9_.\-]{1,100}$/;
const PLATFORM_LABEL = { twitch: 'Twitch', tiktok: 'TikTok', kick: 'Kick', youtube: 'YouTube', rumble: 'Rumble', facebook: 'Facebook', trovo: 'Trovo' };
export async function renameSubscriptionAccount(pool, { guildId, subscriptionId, username, resolve = resolveStreamerIdentity }) {
    const fail = (status, code, error) => ({ ok: false, status, code, error });
    const [[row]] = await pool.execute(
        `SELECT st.streamer_id, st.platform, st.username, st.platform_user_id
           FROM subscriptions s JOIN streamers st ON st.streamer_id = s.streamer_id
          WHERE s.subscription_id = ? AND s.guild_id = ?`,
        [subscriptionId, guildId]);
    if (!row) return fail(404, 'not_found', 'That announcement is not in this server.');
    const wanted = String(username ?? '').trim().replace(/^@/, '');
    if (!NAME.test(wanted)) return fail(400, 'bad_name', 'Enter the new username: letters, numbers, dots, dashes or underscores.');
    const platform = String(row.platform || '').toLowerCase();
    const label = PLATFORM_LABEL[platform] || platform;
    if (wanted.toLowerCase() === String(row.username || '').toLowerCase()) {
        return { ok: true, unchanged: true, platform, from: row.username, to: row.username };
    }
    const identity = await resolve(platform, wanted);
    if (!identity) return fail(404, 'no_account', `There is no ${label} account called ${wanted}.`);
    const stored = String(row.platform_user_id || '');
    const sameAccount = stored && !stored.startsWith('temp_') && String(identity.platformUserId) === stored
        // YouTube and Facebook use the name itself as the id, so a different name is never provably the same account.
        && !['youtube', 'facebook'].includes(platform);
    if (!sameAccount) {
        return fail(409, 'different_account', `${wanted} is a different ${label} account, not this one renamed. `
            + 'Add it with "Add a platform", then delete this one.');
    }
    const to = String(identity.canonicalUsername || wanted).slice(0, 255);
    const [[taken]] = await pool.execute(
        'SELECT streamer_id FROM streamers WHERE platform = ? AND LOWER(username) = LOWER(?) AND streamer_id <> ?',
        [row.platform, to, row.streamer_id]);
    if (taken) return fail(409, 'name_taken', `Another ${label} entry already uses ${to}. Ask the bot owner to merge them.`);
    await pool.execute(
        `UPDATE streamers SET username = ?, profile_image_url = COALESCE(?, profile_image_url),
                normalized_username = CASE WHEN normalized_username IS NULL THEN NULL ELSE LOWER(?) END
          WHERE streamer_id = ? AND platform_user_id = ?`,
        [to, identity.profileImageUrl || null, to, row.streamer_id, stored]);
    logger.info('[renameSubscriptionAccount] renamed', { guildId, streamerId: row.streamer_id, platform, from: row.username, to });
    return { ok: true, platform, from: row.username, to };
}
