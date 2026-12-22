/*
 * "Feeds that stopped working" (server overview, dashboard/views/partials/manage/_feed-problems-banner.ejs).
 *
 * Each per-server source below already records its own failures; this only reads them. A row counts when it is
 * failing NOW, not after one blip: several checks in a row, or suspended by the bot, or (for things that run rarely)
 * its last run failed. Every source clears its error on the next good run, so the list empties itself once fixed.
 * Platform-wide sources (X, YouTube WebSub, TikTok resolver...) are core/feeds/feed-health.js, an operations view.
 */
import pool from '../utils/db.js';

export const FEED_PROBLEM_SOURCES = Object.freeze([
    {
        kind: 'YouTube channel', page: 'feeds',
        sql: `SELECT id, COALESCE(NULLIF(channel_name, ''), youtube_channel_id) AS label, last_error AS error, failed_count AS fails, suspended_until
                FROM youtube_feeds WHERE guild_id = ? AND last_error IS NOT NULL AND last_error <> ''
                 AND (failed_count >= 2 OR suspended_until > NOW())`,
    },
    {
        kind: 'RSS feed', page: 'feeds',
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
        kind: 'Repeating event', fix: 'Fix the cause, then resume it with /schedule discord recurring-pause paused:False',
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

export default { listFeedProblems, FEED_PROBLEM_SOURCES, toProblem };
