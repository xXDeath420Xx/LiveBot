/**
 * How long the website's own pages and requests take, per address pattern and day, for all servers together.
 *
 * A request is timed from its first middleware to the moment its answer begins (a download or a live connection counts until
 * it starts). It is filed under the pattern its route was written with, "GET /manage/:guildId/audit-logs": no id, no name,
 * nothing about who asked. Files and addresses without a route are not counted.
 *
 * Each process counts in memory and adds to page_times (migration 780, kept 90 days) once a minute. The owner console
 * (/super-admin/platform-metrics) and the weekly health report list the slowest ones. Made after the Action log had taken
 * 40 seconds for weeks without anybody knowing (29 December 2026).
 */
import logger from '../utils/logger.js';
import { saveOnStop } from './shutdown.js';

export const SLOW_MS = 1000;
export const VERY_SLOW_MS = 3000;
const LOG_MS = 10_000;            // an answer this late is a line in the log too, once an hour per pattern
const LOG_AGAIN_MS = 3600_000;
const FLUSH_MS = 60_000;
const MAX_PATTERNS = 3000;

/** "GET /api/guilds/:id/streaming/teams" for a request that a route answers, else null. */
export function patternOf(req) {
    const own = req.route?.path;
    if (own == null) return null;
    const path = String(Array.isArray(own) ? own[0] : own);
    // Where the router hangs is known only as it was asked for: a part with a digit or a capital in it is an id.
    const base = String(req.baseUrl || '').split('/').map((part) => (/^[a-z-]{0,40}$/.test(part) ? part : ':id')).join('/');
    return `${req.method === 'HEAD' ? 'GET' : req.method} ${base}${path === '/' && base ? '' : path}`.slice(0, 190);
}

export function createPageTimes({ clock = () => performance.now(), now = () => Date.now(), log = logger } = {}) {
    let counts = new Map();       // pattern -> [requests, ms in all, longest, over SLOW_MS, over VERY_SLOW_MS]
    const logged = new Map();     // pattern -> when it was last in the log

    function add(route, [n, total, max, slow, very]) {
        const c = counts.get(route) || [0, 0, 0, 0, 0];
        if (!c[0] && counts.size >= MAX_PATTERNS) return;
        counts.set(route, [c[0] + n, c[1] + total, Math.max(c[2], max), c[3] + slow, c[4] + very]);
    }

    function note(route, ms) {
        add(route, [1, ms, ms, ms >= SLOW_MS ? 1 : 0, ms >= VERY_SLOW_MS ? 1 : 0]);
        if (ms < LOG_MS || now() - (logged.get(route) ?? -LOG_AGAIN_MS) < LOG_AGAIN_MS) return;
        logged.set(route, now());
        log.warn(`[PageTimes] ${route} took ${Math.round(ms / 1000)} s to answer`);
    }

    function middleware(req, res, next) {
        const from = clock();
        const writeHead = res.writeHead;
        res.writeHead = function timed(...args) {
            res.writeHead = writeHead;
            const route = patternOf(req);
            if (route) note(route, clock() - from);
            return writeHead.apply(res, args);
        };
        next();
    }

    /** Add what was counted since the last time to the table. What could not be saved is counted again next time. */
    async function flush(db) {
        if (!counts.size) return 0;
        const batch = [...counts];
        counts = new Map();
        try {
            await db.query(`INSERT INTO page_times (day, route, requests, total_ms, max_ms, slow, very_slow)
                VALUES ${batch.map(() => '(UTC_DATE(), ?, ?, ?, ?, ?, ?)').join(', ')}
                ON DUPLICATE KEY UPDATE requests = requests + VALUES(requests), total_ms = total_ms + VALUES(total_ms),
                    max_ms = GREATEST(max_ms, VALUES(max_ms)), slow = slow + VALUES(slow), very_slow = very_slow + VALUES(very_slow)`,
            batch.flatMap(([route, c]) => [route, c[0], Math.round(c[1]), Math.round(c[2]), c[3], c[4]]));
            return batch.length;
        } catch (err) {
            for (const [route, c] of batch) add(route, c);
            if (err.code !== 'ER_NO_SUCH_TABLE') log.warn('[PageTimes] could not save', { error: err.message });
            return 0;
        }
    }

    return { middleware, flush, note };
}

/** Count this process's requests from here on. */
export function startPageTimes(app, db) {
    const times = createPageTimes();
    app.use(times.middleware);
    setInterval(() => { times.flush(db); }, FLUSH_MS).unref();
    saveOnStop('page times', () => times.flush(db));
}

/**
 * The slowest patterns of the last days, those with the most answers over VERY_SLOW_MS first.
 * @returns {Promise<{ days: number, requests: number, slow: number, very: number, worst: { route: string, requests: number, mean: number, max: number, slow: number, very: number }[] }>}
 */
export async function loadPageTimes(db, { days = 7, limit = 15 } = {}) {
    const [rows] = await db.query(
        `SELECT route, SUM(requests) AS requests, SUM(total_ms) AS total, MAX(max_ms) AS max, SUM(slow) AS over_one, SUM(very_slow) AS over_three
           FROM page_times WHERE day > UTC_DATE() - INTERVAL ? DAY GROUP BY route`, [days]);
    const all = rows.map((r) => ({ route: r.route, requests: Number(r.requests), mean: Number(r.total) / Number(r.requests), max: Number(r.max), slow: Number(r.over_one), very: Number(r.over_three) }));
    const sum = (key) => all.reduce((n, r) => n + r[key], 0);
    return {
        days, requests: sum('requests'), slow: sum('slow'), very: sum('very'),
        worst: all.filter((r) => r.slow).sort((a, b) => b.very - a.very || b.slow - a.slow || b.max - a.max).slice(0, limit),
    };
}
