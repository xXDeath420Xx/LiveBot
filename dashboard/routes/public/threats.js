/**
 * Open answers about scams and bans, without signing in: /api/public/threats/*. /docs/open-data explains them (content/open-data.js).
 *
 *   /domains      scam domains added since a time, but none from a list whose licence does not let us pass them on
 *   /stats        how many scam domains, shared bans and blocked pictures there are
 *   /global-bans  the bans on the shared list, by category and severity
 *
 * Nothing here is about a single person: only staff of servers see a listing (/privacy, "Who sees it"). Even a count can give one
 * away, when somebody asks before and after a ban is added or lifted and compares: the shared list changes only a few times a month. So
 * the numbers are those of the start of the month, in tens, and a kind with fewer than ten bans is counted under "other".
 */
import express from 'express';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { MOST_DOMAINS, WITHHELD, sourceCredits } from '../../content/open-data.js';

const KEEP_MS = 5 * 60_000;
const tens = (n) => Math.round(n / 10) * 10;

/** Counts per kind in tens, the small ones in "other", and more of them there until "other" has ten too: { spam: 84, raid: 2, other: 9 } → { spam: 80, other: 10 } */
export function inTens(counts) {
    const kinds = Object.entries(counts).filter(([kind]) => kind !== 'other').sort((a, b) => b[1] - a[1]);
    let other = counts.other || 0;
    while (kinds.length && (kinds.at(-1)[1] < 10 || (other > 0 && other < 10))) other += kinds.pop()[1];
    return Object.fromEntries((other ? [...kinds, ['other', other]] : kinds).map(([kind, n]) => [kind, tens(n)]));
}

export function threatsRouter({ db = pool, now = Date.now } = {}) {
    const router = express.Router();
    const kept = new Map();   // name -> { at, value }

    /** The value of load(), read again when it is older than five minutes. */
    async function cached(name, load) {
        const have = kept.get(name);
        if (have && now() - have.at < KEEP_MS) return have.value;
        const value = await load();
        kept.set(name, { at: now(), value });
        return value;
    }

    const banCounts = () => cached('bans', async () => {
        const month = new Date(now());
        month.setUTCDate(1);
        month.setUTCHours(0, 0, 0, 0);
        // updated_at changes with every update of a row, so a ban lifted since then still counts.
        const [rows] = await db.execute(
            `SELECT category, severity, COUNT(*) AS n FROM global_ban_entries
              WHERE created_at < ? AND (active = 1 OR updated_at >= ?) AND (expires_at IS NULL OR expires_at > ?)
              GROUP BY category, severity`, [month, month, month]);
        const by = (column) => {
            const counts = {};
            for (const r of rows) counts[r[column]] = (counts[r[column]] || 0) + Number(r.n);
            return inTens(counts);
        };
        const count = rows.reduce((sum, r) => sum + Number(r.n), 0);
        const enough = count >= 10;
        return { count: enough ? tens(count) : null, by_category: enough ? by('category') : {}, by_severity: enough ? by('severity') : {}, as_of: month.toISOString().slice(0, 10) };
    });

    const answer = (load) => async (req, res) => {
        try {
            const value = await load(req);
            res.set('Access-Control-Allow-Origin', '*').set('Cache-Control', 'public, max-age=300').json(value);
        } catch (err) {
            logger.error('[PublicThreats] answer failed', { path: req.path, error: err.message });
            res.status(500).json({ error: 'This cannot be read right now. Try again in a few minutes.' });
        }
    };

    router.get('/domains', (req, res, next) => {
        const asked = String(req.query.since || '').slice(0, 40);
        req.since = asked ? new Date(asked) : new Date(now() - 24 * 60 * 60_000);
        if (Number.isNaN(req.since.getTime())) return res.status(400).json({ error: 'Write since as a day or a time, for example 2026-12-29 or 2026-12-29T12:00:00Z.' });
        next();
    }, answer(async ({ since }) => {
        const [rows] = await db.execute(
            `SELECT domain, source, added_at FROM phishing_domains
              WHERE added_at >= ? AND source NOT IN (${WITHHELD.map(() => '?').join(', ')})
              ORDER BY added_at DESC LIMIT ${MOST_DOMAINS + 1}`, [since, ...WITHHELD]);
        const items = rows.slice(0, MOST_DOMAINS);
        return { since: since.toISOString(), count: items.length, cut: rows.length > items.length, items, sources: sourceCredits() };
    }));

    router.get('/stats', answer(() => cached('stats', async () => {
        const [[domains]] = await db.execute('SELECT COUNT(*) AS n, MAX(last_seen_at) AS newest FROM phishing_domains');
        const [[images]] = await db.execute('SELECT COUNT(*) AS n FROM blocked_images');
        const { count, as_of } = await banCounts();
        return {
            phishing_domains: { count: Number(domains.n), newest: domains.newest },
            global_bans: { count, as_of },
            blocked_images: { count: Number(images.n) },
            generated_at: new Date(now()).toISOString(),
        };
    })));

    router.get('/global-bans', answer(async () => ({
        ...await banCounts(),
        note: 'Bans in force at the start of this month (UTC), in tens. A kind with fewer than ten is counted under "other".',
    })));

    return router;
}
