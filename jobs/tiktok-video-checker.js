import { pingsIn } from '../core/ping-rules.js';
import cron from '../core/schedule.js';
import logger from '../utils/logger.js';
import pool from '../utils/db.js';
import { getUserVideos, downloadTikTokVideo } from '../utils/platforms/tiktok.js';
import { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder } from 'discord.js';
import { claimPost, markSent, releaseClaim, toMs } from '../core/feeds/latency-ledger.js';
import { reportOk, reportFail } from '../core/feeds/feed-health.js';
import { createAdaptivePoller, nextInterval } from '../core/feeds/adaptive-scheduler.js';
import { renderAnnounceTemplate, firstTodayFor } from '../utils/announce-template.js';
import { refusedAsTooBig, uploadLimit } from '../core/upload-limit.js';
import { channelForCaption } from '../core/caption-routes.js';

let schedulerTask = null;
let poller = null;
/** Set when the process ends (index.js STOPS): no further video is begun, and none is marked as seen that was not posted. */
let stopped = false;

const SUBS_SQL = `
            SELECT DISTINCT s.streamer_id, s.username, s.profile_image_url, s.platform,
                   sub.subscription_id,
                   sub.guild_id, COALESCE(sub.video_announcement_channel_id, sub.announcement_channel_id) AS video_announcement_channel_id,
                   sub.announcement_channel_id AS live_announcement_channel_id,
                   sub.tiktok_vod_notifications AS notify_videos,
                   sub.custom_message, sub.tiktok_embed_video, sub.ping_role_id,
                   sub.feed_posted_from
            FROM streamers s
            JOIN subscriptions sub ON s.streamer_id = sub.streamer_id
            WHERE s.platform = 'tiktok'
            AND sub.tiktok_vod_notifications = 1
            AND COALESCE(sub.video_announcement_channel_id, sub.announcement_channel_id) IS NOT NULL
            AND sub.paused = 0`;

/** Pure: subscription rows grouped into one source per TikTok account. */
export function groupTikTokSources(rows) {
    const map = new Map();
    for (const sub of rows) {
        if (!map.has(sub.streamer_id)) map.set(sub.streamer_id, { ...sub, key: `tiktok:${sub.streamer_id}`, subscriptions: [] });
        map.get(sub.streamer_id).subscriptions.push(sub);
    }
    return [...map.values()];
}

/**
 * Pure: which message text a video post uses. A subscription's custom message is shared with
 * its TikTok LIVE alert. When the server set a separate video channel, that message belongs to
 * the live alert ("... is now live on TikTok playing {game}") and is not reused on video posts;
 * the embed says "uploaded a new TikTok". With one channel for both, it stays the video text.
 */
export function videoMessageTemplate(sub) {
    if (!sub?.custom_message) return null;
    const live = sub.live_announcement_channel_id || null;
    const video = sub.video_announcement_channel_id || null;
    if (live && video && String(live) !== String(video)) return null;
    return sub.custom_message;
}

/** Poll intervals per TikTok account (core/feeds/adaptive-scheduler.js nextInterval). */
export const TIKTOK_INTERVALS = Object.freeze({ min: 90_000, base: 180_000, max: 600_000, hotMs: 48 * 3600_000, coldMs: 14 * 86400_000 });

/**
 * Check for new TikTok videos and announce them
 */
async function checkTikTokVideos(client) {
    try {
        logger.info('[TikTok Video Checker] Starting video check cycle');

        // Get all TikTok streamers with video notifications enabled
        const [subscriptions] = await pool.execute(`
            SELECT DISTINCT s.streamer_id, s.username, s.profile_image_url, s.platform,
                   sub.subscription_id,
                   sub.guild_id, COALESCE(sub.video_announcement_channel_id, sub.announcement_channel_id) AS video_announcement_channel_id,
                   sub.announcement_channel_id AS live_announcement_channel_id,
                   sub.tiktok_vod_notifications AS notify_videos,
                   sub.custom_message, sub.tiktok_embed_video, sub.ping_role_id,
                   sub.feed_posted_from
            FROM streamers s
            JOIN subscriptions sub ON s.streamer_id = sub.streamer_id
            WHERE s.platform = 'tiktok'
            AND sub.tiktok_vod_notifications = 1
            AND COALESCE(sub.video_announcement_channel_id, sub.announcement_channel_id) IS NOT NULL
            -- Skip subscriptions paused by the leveling gate or by streamer-departure. Without
            -- this, somebody who left the server still gets their TikTok VODs posted in it.
            AND sub.paused = 0
        `);

        if (subscriptions.length === 0) {
            logger.info('[TikTok Video Checker] No TikTok video subscriptions found');
            return;
        }

        logger.info(`[TikTok Video Checker] Checking ${subscriptions.length} TikTok users for new videos`);

        // Group subscriptions by streamer to avoid duplicate API calls
        const streamerMap = new Map();
        for (const sub of subscriptions) {
            if (!streamerMap.has(sub.streamer_id)) {
                streamerMap.set(sub.streamer_id, {
                    ...sub,
                    subscriptions: []
                });
            }
            streamerMap.get(sub.streamer_id).subscriptions.push(sub);
        }

        // Check streamers in parallel batches of 3 for faster processing
        const streamers = Array.from(streamerMap.values());
        const BATCH_SIZE = 3;

        for (let i = 0; i < streamers.length && !stopped; i += BATCH_SIZE) {
            const batch = streamers.slice(i, i + BATCH_SIZE);

            await Promise.all(batch.map(async (streamerData) => {
                try {
                    await checkStreamerVideos(client, streamerData);
                } catch (error) {
                    logger.error(`[TikTok Video Checker] Error checking ${streamerData.username}:`, {
                        error: error.message,
                        streamer: streamerData.username
                    });
                }
            }));

            // Small delay between batches to avoid rate limits
            if (i + BATCH_SIZE < streamers.length) {
                await new Promise(resolve => setTimeout(resolve, 500));
            }
        }

        logger.info('[TikTok Video Checker] Video check cycle complete');
    } catch (error) {
        logger.error('[TikTok Video Checker] Error in video check cycle:', {
            error: error.message,
            stack: error.stack
        });
    }
}

/**
 * Check a specific streamer for new videos
 */
export async function checkStreamerVideos(client, streamerData, { latest = getUserVideos } = {}) {
    const { streamer_id, username, profile_image_url, subscriptions } = streamerData;

    logger.info(`[TikTok Video Checker] Checking ${username} for new videos`);

    // Fetch recent videos from TikTok (check last 15 to catch up on any missed)
    const detectedAt = Date.now();
    const videos = await latest(username, 15);

    if (videos.length === 0) {
        // getUserVideos returns [] when every method failed; an account with no videos is rare.
        reportFail(`tiktok:${username}`, 'no videos returned', { platform: 'tiktok', label: `TikTok @${username}` });
        logger.info(`[TikTok Video Checker] No videos found for ${username}`);
        throw new Error('no videos returned'); // the adaptive poller backs off; the cron path logs it per account
    }
    reportOk(`tiktok:${username}`, { platform: 'tiktok', label: `TikTok @${username}` });
    const newestPost = Math.max(0, ...videos.map(v => toMs(v.posted_at) || 0)) || null;

    // Get fresh avatar from video data (TikWM returns author.avatar)
    let freshAvatarUrl = profile_image_url;
    const firstVideoWithAvatar = videos.find(v => v.author?.avatar);
    if (firstVideoWithAvatar?.author?.avatar) {
        freshAvatarUrl = firstVideoWithAvatar.author.avatar;

        // Update the database with fresh avatar if it changed
        if (freshAvatarUrl !== profile_image_url) {
            try {
                await pool.execute(
                    'UPDATE streamers SET profile_image_url = ? WHERE streamer_id = ?',
                    [freshAvatarUrl, streamer_id]
                );
                logger.info(`[TikTok Video Checker] Updated avatar for ${username}: ${freshAvatarUrl}`);
            } catch (dbError) {
                logger.warn(`[TikTok Video Checker] Failed to update avatar for ${username}:`, {
                    error: dbError.message
                });
            }
        }
    }

    // Check which videos are new (not in database)
    for (const video of videos) {
        if (stopped) break;   // the next start finds the rest again
        try {
            // Check if video already announced (by video_id OR by URL to catch duplicate IDs)
            const [[existing]] = await pool.execute(
                'SELECT id FROM tiktok_video_posts WHERE video_id = ? OR video_url = ?',
                [video.video_id, video.url || null]
            );

            if (existing) {
                continue; // Video already announced
            }

            // This is a new video - save it and announce to all subscribed guilds
            // Convert ISO datetime to MySQL format
            let postedAtMysql = null;
            if (video.posted_at) {
                const date = new Date(video.posted_at);
                if (!isNaN(date.getTime())) {
                    postedAtMysql = date.toISOString().slice(0, 19).replace('T', ' ');
                }
            }

            // Second line of defence: even with no watermark, never backfill.
            if (video.posted_at) {
                const videoAge = Date.now() - new Date(video.posted_at).getTime();
                if (videoAge > 24 * 60 * 60 * 1000) {
                    // Still save to DB so we don't re-check, but don't announce
                    await pool.execute(`
                        INSERT INTO tiktok_video_posts
                        (streamer_id, video_id, video_url, title, description, thumbnail_url,
                         view_count, like_count, share_count, comment_count, posted_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    `, [streamer_id, video.video_id, video.url || null, (video.title || '').substring(0, 500),
                        (video.description || '').substring(0, 2000), video.thumbnail || null,
                        // Same fields as the insert below (utils/platforms/tiktok.js returns view_count etc.; the old
                        // views/likes/shares/comments names do not exist, so these rows were saved with zeros).
                        video.view_count ?? 0, video.like_count ?? 0, video.share_count ?? 0, video.comment_count ?? 0, postedAtMysql]);
                    logger.info(`[TikTok Video Checker] Skipping old video ${video.video_id} from ${username} (${Math.round(videoAge / 3600000)}h old)`);
                    continue;
                }
            }

            logger.info(`[TikTok Video Checker] New video from ${username}: ${video.video_id}`);

            // Announce to all subscribed guilds - use fresh avatar
            video._detectedAt = detectedAt;
            let announceErrors = 0;
            let announced = 0;
            let unfinished = false;
            for (const sub of subscriptions) {
                if (stopped) { unfinished = true; break; }
                try {
                    // The watermark, checked per guild because each one switched the feed
                    // on at its own moment. Nothing that already existed at that instant is
                    // ever announced there — stricter than the 24-hour rule above, which
                    // would still let through a video posted twenty-three hours ago.
                    if (sub.feed_posted_from && video.posted_at
                        && new Date(video.posted_at) <= new Date(sub.feed_posted_from)) {
                        logger.info(`[TikTok Video Checker] ${video.video_id} predates guild ${sub.guild_id}'s watermark — not announced there`);
                        continue;
                    }
                    const r = await announceVideo(client, sub, video, username, freshAvatarUrl);
                    if (r === 'unfinished') unfinished = true;
                    else if (r) announced++;
                } catch (error) {
                    announceErrors++;
                    logger.error(`[TikTok Video Checker] Failed to announce video to guild ${sub.guild_id}:`, {
                        error: error.message
                    });
                }
            }
            // The row marks the video as seen, so it is only written once the video has been posted. When every send failed (Discord down, a
            // rate limit) or the process ends in the middle, the next check does the rest; the ledger stops doubles in any channel that
            // did get it.
            if (unfinished || (announceErrors && !announced)) {
                logger.warn(`[TikTok Video Checker] ${video.video_id} from ${username}: ${unfinished ? 'not posted everywhere yet' : 'every announce failed'}, retried next check`);
                continue;
            }
            await pool.execute(`
                INSERT INTO tiktok_video_posts
                (streamer_id, video_id, video_url, title, description, thumbnail_url,
                 view_count, like_count, share_count, comment_count, posted_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                streamer_id,
                video.video_id,
                video.url || null,
                (video.title || 'Untitled').substring(0, 255),
                video.description || null,
                video.thumbnail || null,
                video.view_count ?? 0,
                video.like_count ?? 0,
                video.share_count ?? 0,
                video.comment_count ?? 0,
                postedAtMysql
            ]);
        } catch (error) {
            logger.error(`[TikTok Video Checker] Error processing video ${video.video_id}:`, {
                error: error.message
            });
        }
    }
    return { lastPostAt: newestPost };
}

/** The link in the text, where the video file is not attached. */
export const withLink = (payload, url) => ({ ...payload, content: payload.content ? `${payload.content}\n${url}` : url });

/** The post for a new video, without the file or the link; also what the TikTok page shows (core/post-previews/tiktok-video.js). */
export function videoPost(subscription, video, username, profileImageUrl, onUnknown = null) {
    const { ping_role_id } = subscription;
    const custom_message = videoMessageTemplate(subscription);

    // Build video caption/description
    let caption = video.description || '';

    // Truncate caption if too long
    if (caption.length > 500) {
        caption = caption.substring(0, 497) + '...';
    }

    // Build ping content from custom_message — placed as message content (not inside embed)
    // Escape Discord markdown in dynamic values to prevent formatting issues (e.g. robinooo_ losing the underscore)
    const escMd = str => str.replace(/([_*~`|\\])/g, '\\$1');
    let pingContent = '';
    // What the server itself wrote or chose, without the caption and title: only a ping in there goes out (core/ping-rules.js).
    let ownPings = custom_message ? renderAnnounceTemplate(custom_message, { everyone: '@everyone', here: '@here' }) : '';
    if (custom_message) {
        // utils/announce-template.js; the same message is the live-alert text, so {platform} and {game} are filled too.
        pingContent = renderAnnounceTemplate(custom_message, {
            username: escMd(username),
            streamer: escMd(username),
            platform: 'TikTok',
            url: video.url || '',
            title: escMd(video.title || ''),
            game: '',
            description: escMd(caption || ''),
            everyone: '@everyone',
            here: '@here',
        }, { onUnknown }).trim();
    }

    // Prepend ping role mention if configured
    if (ping_role_id) {
        const mention = ping_role_id === 'everyone' ? '@everyone' : `<@&${ping_role_id}>`;
        pingContent = pingContent ? `${mention} ${pingContent}` : mention;
        ownPings += ` ${mention}`;
    }

    let embedDescription = caption || 'Check out this new TikTok!';

    // Create FreshTok-style embed
    const embed = new EmbedBuilder()
        .setColor('#5865F2') // Discord blurple to match FreshTok style
        .setTitle(`${username} uploaded a new TikTok!`)
        .setDescription(embedDescription)
        .setThumbnail(video.thumbnail || profileImageUrl || null) // Thumbnail on right side like FreshTok
        .setTimestamp();

    // Create "View on TikTok" button (matching FreshTok style)
    const viewButton = new ButtonBuilder()
        .setLabel('View on TikTok')
        .setStyle(ButtonStyle.Link)
        .setURL(video.url);

    // Create "View Analytics" button linking to our analytics page
    const analyticsButton = new ButtonBuilder()
        .setLabel('View Analytics')
        .setStyle(ButtonStyle.Link)
        .setURL(`https://certifriedmultitool.com/analytics/${username}`);

    const row = new ActionRowBuilder().addComponents(viewButton, analyticsButton);

    return {
        content: pingContent || undefined,
        embeds: [embed],
        components: [row],
        allowedMentions: pingsIn(ownPings)
    };
}

/**
 * Announce a new video to a guild
 */
export async function announceVideo(client, subscription, video, username, profileImageUrl) {
    const { guild_id, video_announcement_channel_id, tiktok_embed_video } = subscription;
    const embedVideo = tiktok_embed_video !== 0; // Default true

    let guild = null;
    let announcingClient = client;

    // Try current client first
    guild = client.guilds.cache.get(guild_id);

    // If not found, search through all bot clients (including custom bots)
    if (!guild && global.botManager?.clients) {
        for (const [botId, botClient] of global.botManager.allClientEntries()) {
            const foundGuild = botClient.guilds.cache.get(guild_id);
            if (foundGuild) {
                guild = foundGuild;
                announcingClient = botClient;
                logger.info(`[TikTok Video Checker] Found guild ${guild_id} in bot ${botId}`);
                break;
            }
        }
    }

    if (!guild) {
        logger.warn(`[TikTok Video Checker] Guild ${guild_id} not found in any bot client`);
        return;
    }

    // A rule of the TikTok page sends videos with certain words in the caption to another channel (core/caption-routes.js).
    const routed = await channelForCaption(subscription.subscription_id, video.description);
    if (routed) logger.info(`[TikTok Video Checker] ${video.video_id} -> ${routed.channelId} (matched "${routed.word}")`);
    const channel = guild.channels.cache.get(routed?.channelId) || guild.channels.cache.get(video_announcement_channel_id);   // a deleted channel of a rule: the creator's own
    const destinationId = channel?.id ?? video_announcement_channel_id;
    if (!channel) {
        logger.warn(`[TikTok Video Checker] Channel ${destinationId} not found in guild ${guild_id}`);
        return;
    }

    let messagePayload = videoPost(subscription, video, username, profileImageUrl, (tokens) => {
        if (!firstTodayFor(`tiktok-video:${guild_id}`)) return;
        logger.warn(`[TikTok Video] Message template in guild ${guild_id} has unknown placeholders ${tokens.map(t => `{${t}}`).join(' ')}; rendered with the braces dropped (a link becomes {url}). Fix it on the dashboard.`, { guildId: guild_id, category: 'tiktok' });
    });

    if (embedVideo) {
        // Download and attach the video file
        const videoFile = await downloadTikTokVideo(video.url);

        if (videoFile && videoFile.buffer) {
            if (videoFile.size <= uploadLimit(guild)) {
                const attachment = new AttachmentBuilder(videoFile.buffer, {
                    name: `${username}_${video.video_id}.mp4`
                });
                messagePayload.files = [attachment];
                logger.info(`[TikTok Video Checker] Uploading video file for ${username} (${(videoFile.size / 1024 / 1024).toFixed(2)}MB)`);
            } else {
                logger.warn(`[TikTok Video Checker] Video too large (${(videoFile.size / 1024 / 1024).toFixed(2)}MB), using URL instead`);
                messagePayload = withLink(messagePayload, video.url);
            }
        } else {
            logger.warn(`[TikTok Video Checker] Failed to download video, using URL instead`);
            messagePayload = withLink(messagePayload, video.url);
        }
    } else {
        // Link only — include TikTok URL in message content (no video download)
        messagePayload = withLink(messagePayload, video.url);
        logger.info(`[TikTok Video Checker] Link-only mode for ${username} in guild ${guild_id}`);
    }

    if (stopped) return 'unfinished';   // the download took until the end of the process
    // Send single message with video + embed + button. Claimed in the feed ledger first, so two checks (or a
    // restart between the insert and the send) never post it twice in one channel.
    const claim = await claimPost({
        platform: 'tiktok', sourceId: video.video_id, channelId: destinationId, guildId: guild_id,
        feedId: subscription.subscription_id, publishedAt: toMs(video.posted_at), detectedAt: video._detectedAt || Date.now(), path: 'poll',
    });
    if (claim.unfinished) return 'unfinished';
    if (!claim.ok) {
        logger.info(`[TikTok Video Checker] ${video.video_id} not posted in ${destinationId}: ${claim.reason}`);
        return 'duplicate';
    }
    let sent;
    try {
        sent = await sendVideoPost(channel, messagePayload, video.url);
    } catch (err) {
        await releaseClaim(claim.ref);
        throw err;
    }
    await markSent(claim.ref, { messageId: sent?.id });

    logger.info(`[TikTok Video Checker] Announced video ${video.video_id} to guild ${guild_id}`);
    return 'sent';
}

/** Send the post; when Discord finds the video file too big after all, with the link in its place. */
export async function sendVideoPost(channel, payload, url) {
    try {
        return await channel.send(payload);
    } catch (err) {
        if (!payload.files || !refusedAsTooBig(err)) throw err;
        logger.warn(`[TikTok Video Checker] Discord refused the video file as too big, posting the link: ${url}`);
        const { files, ...rest } = payload;
        return channel.send(withLink(rest, url));
    }
}

/**
 * Format large numbers (1000 -> 1K, 1000000 -> 1M)
 */
function formatNumber(num) {
    if (num >= 1000000) {
        return (num / 1000000).toFixed(1) + 'M';
    }
    if (num >= 1000) {
        return (num / 1000).toFixed(1) + 'K';
    }
    return num.toString();
}

/**
 * Start the TikTok video checker scheduler
 * Runs every 2 minutes to check for new videos
 * Runs ONCE globally - announceVideo finds the correct bot for each guild
 */
export function startTikTokVideoChecker(client) {
    stopped = false;
    if (schedulerTask || poller) {
        logger.debug('[TikTok Video Checker] Scheduler already running'); // expected: index.js calls this again once custom bots load
        return;
    }

    // Per-account adaptive polling (core/feeds/adaptive-scheduler.js) instead of every account every 5 minutes:
    // 90 s .. 3 min for accounts that posted in the last 2 days, 3 min normally, 10 min after two quiet weeks,
    // backing off on failures; 3 accounts at a time (the residential resolvers take ~1.5 s each).
    // TIKTOK_POLL=cron restores the old 5-minute cron.
    if (process.env.TIKTOK_POLL === 'cron') {
        schedulerTask = cron.schedule('*/5 * * * *', async () => {
            const defaultClient = global.botManager?.getDefaultClient() || client;
            if (defaultClient) await checkTikTokVideos(defaultClient).catch(error => logger.error('[TikTok Video Checker] Error in scheduled check:', { error: error.message }));
        }, { name: 'tiktok-videos' });
        logger.info('[TikTok Video Checker] Scheduler started (every 5 minutes)');
        return;
    }
    poller = createAdaptivePoller({
        name: 'TikTokPoller',
        log: logger,
        concurrency: 3,
        tickMs: 10_000,
        async list() {
            const [rows] = await pool.execute(SUBS_SQL);
            const sources = groupTikTokSources(rows);
            // last known post per account, so a restart keeps each account's pace
            try {
                const [last] = await pool.execute('SELECT streamer_id, UNIX_TIMESTAMP(MAX(posted_at)) * 1000 AS t FROM tiktok_video_posts GROUP BY streamer_id');
                const at = new Map(last.map(r => [String(r.streamer_id), Number(r.t) || null]));
                for (const src of sources) src.lastPostAt = at.get(String(src.streamer_id)) || null;
            } catch { /* pace hint only */ }
            return sources;
        },
        async run(src) {
            const defaultClient = global.botManager?.getDefaultClient() || client;
            if (!defaultClient) return {};
            // fresh subscription rows for this account (the listing can be a minute old)
            const [rows] = await pool.execute(`${SUBS_SQL} AND s.streamer_id = ?`, [src.streamer_id]);
            const [fresh] = groupTikTokSources(rows);
            if (!fresh) return {};
            const r = await checkStreamerVideos(defaultClient, fresh);
            return { lastPostAt: r?.lastPostAt || null };
        },
        interval: (src, st) => nextInterval({ ...TIKTOK_INTERVALS, lastPostAt: st.lastPostAt, failures: st.failures }),
    });
    poller.start();
    logger.info('[TikTok Video Checker] Adaptive scheduler started (per account, 90 s to 10 min)');
}

/**
 * Stop the TikTok video checker scheduler
 */
export function stopTikTokVideoChecker() {
    stopped = true;
    if (poller) { poller.stop(); poller = null; }
    if (schedulerTask) {
        schedulerTask.stop();
        schedulerTask = null;
        logger.info('[TikTok Video Checker] Scheduler stopped');
    }
}

export default { startTikTokVideoChecker, stopTikTokVideoChecker };
