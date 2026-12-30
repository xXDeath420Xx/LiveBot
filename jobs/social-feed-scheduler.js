import cron from '../core/schedule.js';
import { checkRedditFeeds } from '../core/reddit-feed.js';
import { redditAvailable } from '../utils/reddit.js';
import { checkTwitterFeeds, pollTwitterAccount } from '../core/twitter-feed.js';
import { checkYouTubeFeeds, checkYouTubeFeedsForChannel } from '../core/youtube-feed.js';
import { checkBlueskyFeeds, checkBlueskyFeedsForDid, resolveFeedDids } from '../core/bluesky-feed.js';
import { checkRssFeeds } from '../core/rss-feed.js';
import { createXPoller } from '../core/feeds/x-poller.js';
import { createJetstream, dbState } from '../core/feeds/bluesky-jetstream.js';
import { createYouTubeWebSub, setWebSub } from '../core/feeds/youtube-websub.js';
import { startKickLivePush, stopKickLivePush } from '../core/feeds/kick-live-push.js';
import { startTwitchFastLane, stopTwitchFastLane } from '../core/feeds/twitch-fast-lane.js';
import { startFeedHealthMonitor, stopFeedHealthMonitor } from '../core/feeds/feed-health.js';
import { registerFeedHealers, unregisterFeedHealers } from '../core/feeds/self-heal.js';
import { startPerfMetrics, stopPerfMetrics } from '../core/perf/perf-metrics.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';

let generalScheduledTask = null;
let twitterScheduledTask = null;
let client = null;
let xPoller = null;
let jetstream = null;
let websub = null;
let catchUpTimer = null;

/**
 * Start the social feed scheduler.
 *
 * Push where the platform offers it, adaptive polling where it does not (feed-latency work, 2026-11-21):
 *   - X: per-account adaptive polling (core/feeds/x-poller.js), 30 s .. 5 min. SOCIAL_X_POLL=cron restores
 *     the old 5-minute cron.
 *   - Bluesky: Jetstream push (core/feeds/bluesky-jetstream.js); BLUESKY_JETSTREAM=0 turns it off.
 *   - YouTube uploads: WebSub push (core/feeds/youtube-websub.js); YOUTUBE_WEBSUB=0 turns it off.
 *   - Kick go-lives: live-status webhook + 20 s fast lane (core/feeds/kick-live-push.js); KICK_LIVE_PUSH=0 off.
 *   - Twitch go-lives: EventSub as before, plus a 60 s batched Helix safety net for missed notifications
 *     (core/feeds/twitch-fast-lane.js); TWITCH_FAST_LANE=0 off.
 *   - Reddit, YouTube, Bluesky & RSS: still polled every 15 minutes, as the catch-up path behind the pushes,
 *     plus once ~90 s after start (downtime catch-up), deduped by the feed ledger.
 * Feed health (core/feeds/feed-health.js) and the event-loop / command latency metrics (core/perf) start here.
 * Supports multi-bot system - checks feeds for all bots.
 */
function startSocialFeedScheduler(discordClient) {
    client = discordClient;

    if (generalScheduledTask || twitterScheduledTask || xPoller) {
        logger.warn('[SocialFeedScheduler] Scheduler already running');
        return;
    }

    if (process.env.SOCIAL_X_POLL === 'cron') {
        twitterScheduledTask = cron.schedule('*/5 * * * *', async () => {
            logger.info('[SocialFeedScheduler] Checking Twitter feeds for all bots...');
            await checkAllBotFeeds('twitter');
            logger.info('[SocialFeedScheduler] Twitter feed check completed');
        }, { name: 'x-feeds' });
    } else {
        xPoller = createXPoller({ db: pool, poll: pollTwitterAccount });
        xPoller.start();
    }

    // Reddit, YouTube, Bluesky & RSS - Run every 15 minutes
    generalScheduledTask = cron.schedule('*/15 * * * *', async () => {
        logger.info('[SocialFeedScheduler] Checking Reddit, YouTube, Bluesky & RSS feeds for all bots...');
        await checkAllBotFeeds('general');
        logger.info('[SocialFeedScheduler] General feed check completed');
    }, { name: 'social-feeds' });

    // Catch up on what was posted while the bot was down, once the custom bots are in.
    catchUpTimer = setTimeout(() => {
        catchUpTimer = null;
        checkAllBotFeeds('general').catch(err => logger.warn(`[SocialFeedScheduler] start-up catch-up failed: ${err.message}`));
    }, 90_000);
    catchUpTimer.unref?.();

    if (process.env.BLUESKY_JETSTREAM !== '0') {
        jetstream = createJetstream({
            state: dbState(pool),
            async listDids() {
                const [feeds] = await pool.execute('SELECT * FROM bluesky_feeds');
                return resolveFeedDids(feeds);
            },
            // Wait for the AppView to index top-level posts only: a reply may be filtered out by the feed, so
            // waiting for it to show in the author feed would only delay the check.
            onPost: (ev) => checkBlueskyFeedsForDid(ev.did, { uri: ev.collection === 'app.bsky.feed.post' && !ev.isReply ? ev.uri : null, detectedAt: ev.detectedAt, path: 'push' }),
        });
        jetstream.start().catch(err => logger.warn(`[SocialFeedScheduler] Jetstream start failed: ${err.message}`));
    }

    if (process.env.YOUTUBE_WEBSUB !== '0') {
        websub = createYouTubeWebSub({ db: pool, onVideo: (channelId, opts) => checkYouTubeFeedsForChannel(channelId, opts) });
        setWebSub(websub);
        websub.start();
    }

    startKickLivePush();
    startTwitchFastLane();
    // a source that goes down first tries its own recovery (reconnect, re-subscribe, re-resolve), then alerts
    registerFeedHealers({ jetstream, websub });
    startFeedHealthMonitor();
    startPerfMetrics();

    logger.info('[SocialFeedScheduler] Social feed scheduler started');
    logger.info(`[SocialFeedScheduler] - X: ${xPoller ? 'adaptive per account (30 s .. 5 min)' : 'every 5 minutes'}`);
    logger.info(`[SocialFeedScheduler] - Bluesky: ${jetstream ? 'Jetstream push' : 'poll only'}; YouTube: ${websub ? 'WebSub push' : 'poll only'}`);
    logger.info('[SocialFeedScheduler] - Reddit/YouTube/Bluesky/RSS: every 15 minutes (catch-up)');
}

/**
 * Check feeds for all bots
 */
async function checkAllBotFeeds(type) {
    // Check feeds for default bot
    const defaultClient = global.botManager?.getDefaultClient() || client;
    if (defaultClient) {
        try {
            if (type === 'twitter') {
                await checkTwitterFeeds(defaultClient);
            } else {
                await Promise.allSettled([
                    redditAvailable() ? checkRedditFeeds(defaultClient) : null,
                    checkYouTubeFeeds(defaultClient),
                    checkBlueskyFeeds(defaultClient),
                    checkRssFeeds(defaultClient),
                ]);
            }
        } catch (error) {
            logger.error(`[SocialFeedScheduler] Error during ${type} feed check (default bot):`, error);
        }
    }

    // Check feeds for all custom bots
    if (global.botManager?.clients) {
        for (const [botId, botClient] of global.botManager.allClientEntries()) {
            if (botId === 'default') continue;

            try {
                if (type === 'twitter') {
                    await checkTwitterFeeds(botClient);
                } else {
                    await Promise.allSettled([
                        redditAvailable() ? checkRedditFeeds(botClient) : null,
                        checkYouTubeFeeds(botClient),
                        checkBlueskyFeeds(botClient),
                        checkRssFeeds(botClient)
                    ]);
                }
            } catch (error) {
                logger.error(`[SocialFeedScheduler] Error during ${type} feed check (bot ${botId}):`, error, { botId });
            }
        }
    }
}

/**
 * Stop the social feed scheduler
 */
function stopSocialFeedScheduler() {
    if (generalScheduledTask) {
        generalScheduledTask.stop();
        generalScheduledTask = null;
    }
    if (twitterScheduledTask) {
        twitterScheduledTask.stop();
        twitterScheduledTask = null;
    }
    if (xPoller) { xPoller.stop(); xPoller = null; }
    if (catchUpTimer) { clearTimeout(catchUpTimer); catchUpTimer = null; }
    if (jetstream) { jetstream.stop().catch(() => {}); jetstream = null; }
    if (websub) { websub.stop(); setWebSub(null); websub = null; }
    stopKickLivePush();
    stopTwitchFastLane();
    stopFeedHealthMonitor();
    unregisterFeedHealers();
    stopPerfMetrics();
    logger.info('[SocialFeedScheduler] Social feed scheduler stopped');
}

/**
 * Manually trigger a Twitter feed check (for testing)
 */
async function triggerTwitterCheck() {
    logger.info('[SocialFeedScheduler] Manual Twitter check triggered');
    await checkAllBotFeeds('twitter');
}

export { startSocialFeedScheduler, stopSocialFeedScheduler, triggerTwitterCheck };
