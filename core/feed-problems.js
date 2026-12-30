/*
 * "Feeds that stopped working" (server overview, dashboard/views/partials/manage/_feed-problems-banner.ejs).
 *
 * Each per-server source below already records its own failures; this only reads them. A row counts when it is
 * failing NOW, not after one blip: several checks in a row, or suspended by the bot, or (for things that run rarely)
 * its last run failed. Every source clears its error on the next good run, so the list empties itself once fixed.
 * X, Bluesky and TikTok accounts keep their state in feed_source_health (core/feeds/feed-health.js, "down" after several
 * failed checks and some time), Twitch accounts in streamers.gone_since (jobs/twitch-identity-sync.js, migration 635).
 *
 * `feed` links a source to its list on the Social feeds page, which shows the same words beside the feed (feedStates).
 */
import pool from '../utils/db.js';
import { twitterIdToMs, tidToMs } from './feeds/latency-ledger.js';

// The reader answers for other accounts of the platform, so the trouble is this account. Otherwise it is the platform.
const othersWork = (platform) => `(SELECT COUNT(*) FROM feed_source_health o WHERE o.platform = '${platform}' AND o.is_down = 0
                 AND o.last_ok_ms > (UNIX_TIMESTAMP() - 3600) * 1000) > 0`;
const SINCE = "DATE_FORMAT(FROM_UNIXTIME(COALESCE(h.last_ok_ms, h.down_since_ms) / 1000), '%e %M')";

export const FEED_PROBLEM_SOURCES = Object.freeze([
    {
        kind: 'Twitch streamer', page: 'streamers',
        sql: `SELECT sub.subscription_id AS id, s.username AS label, NULL AS fails, NULL AS suspended_until,
                     CONCAT('Twitch has had no such account since ', DATE_FORMAT(s.gone_since, '%e %M'), ': it was deleted or banned. Their streams cannot be announced.') AS error
                FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
               WHERE sub.guild_id = ? AND sub.paused = 0 AND s.platform = 'twitch' AND s.gone_since IS NOT NULL`,
    },
    {
        kind: 'X account', page: 'feeds', feed: 'twitter',
        sql: `SELECT f.id, CONCAT('@', TRIM(LEADING '@' FROM f.twitter_username)) AS label, NULL AS fails, NULL AS suspended_until,
                     IF(${othersWork('twitter')}, CONCAT('No posts can be read since ', ${SINCE}, '. The account may be renamed, private, suspended or deleted: check the name.'),
                        'X cannot be read at the moment. The bot keeps trying.') AS error
                FROM twitter_feeds f JOIN feed_source_health h ON h.source_key = CONCAT('twitter:', LOWER(TRIM(LEADING '@' FROM f.twitter_username)))
               WHERE f.guild_id = ? AND h.is_down = 1`,
    },
    {
        kind: 'Bluesky account', page: 'feeds', feed: 'bluesky',
        sql: `SELECT f.id, CONCAT('@', TRIM(LEADING '@' FROM f.bluesky_handle)) AS label, NULL AS fails, NULL AS suspended_until,
                     CONCAT('Not found on Bluesky since ', ${SINCE}, '. It may be deleted, or have a new handle.') AS error
                FROM bluesky_feeds f JOIN feed_source_health h ON h.source_key = CONCAT('bluesky:', LOWER(TRIM(LEADING '@' FROM f.bluesky_handle)))
               WHERE f.guild_id = ? AND h.is_down = 1`,
    },
    {
        kind: 'TikTok videos', page: 'tiktok',
        sql: `SELECT sub.subscription_id AS id, CONCAT('@', s.username) AS label, NULL AS fails, NULL AS suspended_until,
                     IF(${othersWork('tiktok')}, CONCAT('No videos can be read since ', ${SINCE}, '. The account may be renamed, private or deleted: check the name.'),
                        'TikTok cannot be read at the moment. The bot keeps trying.') AS error
                FROM subscriptions sub JOIN streamers s ON s.streamer_id = sub.streamer_id
                JOIN feed_source_health h ON h.source_key = CONCAT('tiktok:', s.username)
               WHERE sub.guild_id = ? AND sub.paused = 0 AND s.platform = 'tiktok' AND sub.tiktok_vod_notifications = 1 AND h.is_down = 1`,
    },
    {
        kind: 'YouTube channel', page: 'feeds', feed: 'youtube',
        sql: `SELECT id, COALESCE(NULLIF(channel_name, ''), youtube_channel_id) AS label, last_error AS error, failed_count AS fails, suspended_until
                FROM youtube_feeds WHERE guild_id = ? AND last_error IS NOT NULL AND last_error <> ''
                 AND (failed_count >= 2 OR suspended_until > NOW())`,
    },
    {
        kind: 'RSS feed', page: 'feeds', feed: 'rss',
        sql: `SELECT id, COALESCE(NULLIF(feed_title, ''), feed_url) AS label, last_error AS error, failed_count AS fails, suspended_until
                FROM rss_feeds WHERE guild_id = ? AND last_error IS NOT NULL AND last_error <> ''
                 AND (failed_count >= 2 OR suspended_until > NOW())`,
    },
    {
        kind: 'Game news', page: 'game-news',
        sql: `SELECT id, COALESCE(NULLIF(game_label, ''), preset_key, provider) AS label, last_error AS error, consecutive_failures AS fails, NULL AS suspended_until
                FROM game_patch_watchers WHERE guild_id = ? AND is_enabled = 1 AND consecutive_failures >= 2`,
    },
    {
        kind: 'Fourthwall shop', page: 'fourthwall',
        sql: `SELECT id, COALESCE(NULLIF(shop_name, ''), shop_handle) AS label, last_error AS error, consecutive_failures AS fails, NULL AS suspended_until
                FROM fourthwall_tracked_shops WHERE guild_id = ? AND consecutive_failures >= 2`,
    },
    {
        kind: 'Scheduled message', page: 'scheduled-messages',
        sql: `SELECT id, name AS label, last_error AS error, NULL AS fails, NULL AS suspended_until
                FROM scheduled_announcements WHERE guild_id = ? AND last_error IS NOT NULL AND last_error <> ''
                 AND (enabled = 1 OR last_error LIKE 'Its channel was deleted%')`,
    },
    {
        kind: 'Auto-purge rule', page: 'smart-purge',
        sql: `SELECT id, name AS label, last_error AS error, NULL AS fails, NULL AS suspended_until
                FROM channel_purge_rules WHERE guild_id = ? AND enabled = 1 AND last_error IS NOT NULL AND last_error <> ''`,
    },
    {
        kind: 'Repeating event', page: 'event-reminders', fix: 'Fix the cause, then press Resume at the event',
        sql: `SELECT id, COALESCE(NULLIF(template_name, ''), event_name) AS label, last_error AS error, failure_count AS fails, NULL AS suspended_until
                FROM recurring_events WHERE guild_id = ? AND failure_count >= 1 AND last_error IS NOT NULL AND last_error <> ''`,
    },
]);

/** One line of the list, from a source row. */
export function toProblem(source, row, guildId) {
    return {
        kind: source.kind,
        label: String(row.label || `#${row.id}`).slice(0, 120),
        error: String(row.error || 'it failed').replace(/\s+/g, ' ').slice(0, 200),
        fails: row.fails == null ? null : Number(row.fails),
        suspended: !!(row.suspended_until && new Date(row.suspended_until).getTime() > Date.now()),
        href: source.page ? `/manage/${guildId}?page=${source.page}` : null,
        fix: source.fix || null,
    };
}

/**
 * Everything failing right now in a server, in source order. A source whose table or column is missing (older
 * database, renamed column) is skipped, never an error for the page.
 */
export async function listFeedProblems(guildId, { db = pool, sources = FEED_PROBLEM_SOURCES, limit = 25 } = {}) {
    const out = [];
    for (const source of sources) {
        let rows;
        try { [rows] = await db.query(`${source.sql} LIMIT ${Number(limit) || 25}`, [guildId]); } catch { continue; }
        for (const row of rows || []) out.push(toProblem(source, row, guildId));
    }
    return out.slice(0, limit);
}

/**
 * For the lists on the Social feeds page: when each feed last posted here (the post ledger, 90 days back; X and Bluesky
 * keep the last post itself, so theirs goes further) and what is wrong with it now, in the words of the overview notice.
 * { 'twitter:4': { lastPostAt: Date|null, problem: string|null }, ... } Nothing here may break the page.
 */
export async function feedStates(guildId, { db = pool } = {}) {
    const states = {};
    const at = (feed, id) => (states[`${feed}:${id}`] ||= { lastPostAt: null, problem: null });
    const rows = async (sql) => { try { return (await db.query(sql, [guildId]))[0] || []; } catch { return []; } };
    const seen = (feed, id, ms) => { const s = at(feed, id); if (ms && (!s.lastPostAt || ms > s.lastPostAt.getTime())) s.lastPostAt = new Date(ms); };

    for (const f of await rows('SELECT id, last_tweet_id FROM twitter_feeds WHERE guild_id = ?')) seen('twitter', f.id, f.last_tweet_id ? twitterIdToMs(f.last_tweet_id) : null);
    for (const f of await rows('SELECT id, last_post_uri FROM bluesky_feeds WHERE guild_id = ?')) seen('bluesky', f.id, f.last_post_uri ? tidToMs(String(f.last_post_uri).split('/').pop()) : null);
    for (const r of await rows(`SELECT platform, feed_id, MAX(sent_ms) AS sent_at FROM feed_latency_ledger
         WHERE platform IN ('twitter', 'bluesky', 'youtube') AND kind = 'post' AND guild_id = ? AND feed_id IS NOT NULL AND sent_ms IS NOT NULL
         GROUP BY platform, feed_id`)) seen(r.platform, r.feed_id, Number(r.sent_at));
    for (const source of FEED_PROBLEM_SOURCES.filter((s) => s.feed)) {
        for (const r of await rows(source.sql)) at(source.feed, r.id).problem = toProblem(source, r, guildId).error;
    }
    return states;
}

export default { listFeedProblems, feedStates, FEED_PROBLEM_SOURCES, toProblem };
