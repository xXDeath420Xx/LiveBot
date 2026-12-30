/*
 * X (Twitter) feeds on the adaptive poller (feed-latency work, 2026-11-21).
 *
 * There is no free X API and no push, so X stays polled through FxTwitter (utils/platforms/twitter-api.js),
 * but per account instead of a 5-minute cron for everything:
 *   - one fetch per account for every server that follows it (it was one per feed),
 *   - 30 s while the creator is live (an X handle that matches a streamer with a live post up),
 *     90 s normally, sliding from 30 s towards 90 s over the 6 h after their last post, 5 min after a
 *     quiet week, doubling per failure up to 5 min; every 4 hours once an account is gone (x-gone.js),
 *   - +/- 15 % jitter and at most X_CONCURRENCY requests at a time.
 * At the measured rates (3 accounts) that is about 2 requests a minute to FxTwitter, plus retries of its
 * random 404s. FxTwitter sends no ETag or Last-Modified, so conditional requests are not possible; the 2-minute
 * response cache is capped at 20 s here so a hot account is never served stale data.
 */
import logger from '../../utils/logger.js';
import { createAdaptivePoller, nextInterval } from './adaptive-scheduler.js';
import { twitterIdToMs } from './latency-ledger.js';
import { ASK_GONE_EVERY_MS, goneSince } from './x-gone.js';

const X_CONCURRENCY = Math.max(1, Number(process.env.X_POLL_CONCURRENCY) || 3);
export const X_INTERVALS = Object.freeze({ min: 30_000, base: 90_000, max: 300_000, hotMs: 6 * 3600_000, coldMs: 7 * 86400_000 });

/** Pure: group twitter_feeds rows into one source per account. `liveNames` is a Set of lower-case names live now. */
export function groupXSources(feeds, liveNames = new Set()) {
    const byUser = new Map();
    for (const f of feeds) {
        const user = String(f.twitter_username || '').replace(/^@/, '').toLowerCase();
        if (!user) continue;
        if (!byUser.has(user)) byUser.set(user, { key: `x:${user}`, username: user, feeds: [], lastPostAt: null, live: liveNames.has(user) });
        const src = byUser.get(user);
        src.feeds.push(f);
        const t = f.last_tweet_id ? twitterIdToMs(f.last_tweet_id) : null;
        if (t && (!src.lastPostAt || t > src.lastPostAt)) src.lastPostAt = t;
    }
    return [...byUser.values()];
}

/**
 * @param {object} deps
 * @param {object} deps.db                      pool
 * @param {(username, feeds, opts) => Promise<{newestAt}>} deps.poll   core/twitter-feed.js pollTwitterAccount
 */
export function createXPoller({ db, poll, log = logger, tickMs = 5000 } = {}) {
    return createAdaptivePoller({
        name: 'XPoller',
        log,
        tickMs,
        concurrency: X_CONCURRENCY,
        async list() {
            const [feeds] = await db.execute('SELECT * FROM twitter_feeds');
            let live = new Set();
            try {
                const [rows] = await db.execute('SELECT DISTINCT LOWER(username) AS u FROM live_announcements');
                live = new Set(rows.map(r => r.u));
            } catch { /* liveness is only a speed hint */ }
            return groupXSources(feeds, live);
        },
        async run(src) {
            // Fresh rows: the listing is up to a minute old and last_tweet_id moves with every post.
            const [feeds] = await db.execute('SELECT * FROM twitter_feeds WHERE LOWER(twitter_username) IN (?, ?)', [src.username, `@${src.username}`]);
            if (!feeds.length) return { lastPostAt: src.lastPostAt };
            const r = await poll(src.username, feeds, { path: 'poll', maxAgeMs: 20_000 });
            return { lastPostAt: r?.newestAt || null };
        },
        interval: (src, st) => (goneSince(src.feeds) ? ASK_GONE_EVERY_MS : nextInterval({ ...X_INTERVALS, lastPostAt: st.lastPostAt, live: st.live, failures: st.failures })),
    });
}
