/*
 * The shoutout list: streamers staff promote for SHOUTOUT_DAYS days in the shoutout channel of the Community support
 * page. One set of rules for /alerts shoutout (commands/admin/shoutout.js) and the Auto Shoutouts page
 * (partials/manage/_shoutouts.ejs). They leave by themselves (jobs/streamer-departure-sweeper.js endShoutouts).
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { getTwitchUser } from '../utils/platforms/twitch-api.js';
import { validateAnnounceTemplate } from '../utils/announce-template.js';
import { findBlockedStreamer } from './streamer-blocklist.js';
import { ON_LIST_SQL, removeSubscription, restartSubscriptions, setShoutoutEnd } from './streamer-departure.js';

export const DEFAULT_MESSAGE = 'Top supporter of the month is live! Go show them love and support';

/** The channel shoutouts are posted in, or null while none is chosen. */
export async function shoutoutChannel(guildId) {
    const [rows] = await pool.execute('SELECT shoutout_channel_id FROM community_support_config WHERE guild_id = ?', [guildId]);
    return rows[0]?.shoutout_channel_id || null;
}

/** Who is on the list now, by name. `permanent` ones never leave by themselves. */
export async function listShoutouts(guildId, channelId) {
    const [subs] = await pool.execute(
        `SELECT sub.*, st.username
         FROM subscriptions sub
         JOIN streamers st ON sub.streamer_id = st.streamer_id
         WHERE sub.guild_id = ? AND sub.announcement_channel_id = ? AND ${ON_LIST_SQL}
         ORDER BY st.username`,
        [guildId, channelId]
    );
    return subs;
}

/** Take everybody off who is not permanent ("Recently removed" on the Streamers page can put one back). Returns their names. */
export async function clearShoutouts(guildId, channelId) {
    const going = (await listShoutouts(guildId, channelId)).filter((s) => !Number(s.permanent));
    for (const s of going) await removeSubscription(guildId, s.subscription_id);
    return going.map((s) => s.username);
}

/**
 * Add Twitch names (commas or new lines between them) for SHOUTOUT_DAYS days, with one go-live message for all of them.
 * @returns {Promise<{ error?: string, added: string[], existing: string[], failed: Array<{ username: string, reason: string }> }>}
 */
export async function addShoutouts(guildId, channelId, names, message = null, { lookup = getTwitchUser, pauseMs = 200 } = {}) {
    const added = [], existing = [], failed = [];
    const checked = validateAnnounceTemplate(message);
    if (!checked.ok) return { error: checked.error, added, existing, failed };
    const usernames = String(names || '').split(/[,\n]+/).map((u) => u.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
    if (!usernames.length) return { error: 'Enter at least one Twitch name.', added, existing, failed };
    const text = message || DEFAULT_MESSAGE;

    for (const username of usernames) {
        try {
            const twitchUser = await lookup(username);
            if (!twitchUser) {
                failed.push({ username, reason: 'not found on Twitch' });
                continue;
            }
            if (await findBlockedStreamer(guildId, { platform: 'twitch', platformUserId: twitchUser.id, username: twitchUser.login })) {
                failed.push({ username: twitchUser.login, reason: "on this server's blocked streamers list" });
                continue;
            }

            const [known] = await pool.execute('SELECT streamer_id FROM streamers WHERE platform = ? AND platform_user_id = ?', ['twitch', twitchUser.id]);
            let streamerId = known[0]?.streamer_id;
            if (!streamerId) {
                const [result] = await pool.execute(
                    `INSERT INTO streamers (platform, platform_user_id, username, profile_image_url)
                     VALUES ('twitch', ?, ?, ?)`,
                    [twitchUser.id, twitchUser.login, twitchUser.profile_image_url || null]
                );
                streamerId = result.insertId;
            }

            const [here] = await pool.execute('SELECT subscription_id FROM subscriptions WHERE guild_id = ? AND streamer_id = ?', [guildId, streamerId]);
            if (here.length > 0) {
                // Taken off the list or paused before: back on it, as a shoutout. Anybody already followed stays as they are.
                if (await restartSubscriptions(guildId, { streamerId })) {
                    await pool.execute('UPDATE subscriptions SET announcement_channel_id = ?, custom_message = ? WHERE guild_id = ? AND streamer_id = ?', [channelId, text, guildId, streamerId]);
                    await setShoutoutEnd(guildId, streamerId);
                    added.push(twitchUser.login);
                } else existing.push(twitchUser.login);
                continue;
            }

            // 'external': a shoutout is staff promoting a streamer, who need not be, and often is not, a member of this
            // server. Departure tracking must never retire these.
            await pool.execute(
                `INSERT INTO subscriptions (guild_id, streamer_id, announcement_channel_id, custom_message, delete_on_end, permanent, tracking_origin)
                 VALUES (?, ?, ?, ?, 1, 0, 'external')`,
                [guildId, streamerId, channelId, text]
            );
            await setShoutoutEnd(guildId, streamerId);   // off the list again after SHOUTOUT_DAYS
            added.push(twitchUser.login);
            await new Promise((r) => setTimeout(r, pauseMs));   // Twitch's rate limit
        } catch (error) {
            logger.warn(`[Shoutout] ${username} could not be added in guild ${guildId}: ${error.message}`);
            failed.push({ username, reason: 'could not be saved' });
        }
    }
    logger.info(`[Shoutout] Added ${added.length} streamers to shoutout in guild ${guildId}`);
    return { added, existing, failed };
}
