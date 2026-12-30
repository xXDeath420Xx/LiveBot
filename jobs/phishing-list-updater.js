import cron from '../core/schedule.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { isSafeDomain, SAFE_DOMAINS, overrideSafeDomains, listEntry } from '../core/safe-domains.js';
import { reloadPhishingList } from '../core/phishing-detection-manager.js';

let scheduledTask = null;
let isInitialized = false;

const SOURCES = {
    'discord-phishing-links': 'https://raw.githubusercontent.com/nikolaischunk/discord-phishing-links/main/domain-list.json',
    // The project moved to the Phishing-Database organisation and split the list into parts (2026-12-21): the old
    // single file 404s. The manifest names the part files, relative to its own folder (parseManifest).
    'phishing-database': 'https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/master/phishing-domains-ACTIVE/phishing-domains-ACTIVE.manifest.txt',
    // Discord-specific scam domains (~37k), curated by the Discord-AntiScam project. One domain per line (migration 478).
    'discord-antiscam': 'https://raw.githubusercontent.com/Discord-AntiScam/scam-links/main/list.txt'
};

// A 'manual' row (a blocked domain report, core/domain-reports.js) stays manual when a feed lists it too,
// so the 30-day stale prune below never removes it.
const BATCH_SIZE = 500;
const FETCH_TIMEOUT = 30000;
// phishing_domains.domain is VARCHAR(255) and is the PRIMARY KEY, so it can't simply be
// widened. The upstream feeds occasionally carry junk lines longer than that (wrapped
// text, pasted URLs), and because the insert is one multi-row statement per batch, a
// single over-length entry made MariaDB reject the whole 500-domain batch — silently
// discarding ~7k legitimate domains per sync. Drop the offenders at ingest instead.
const MAX_DOMAIN_LENGTH = 255;

/**
 * The part files a manifest lists, as absolute URLs beside the manifest: one name per line, each once (the upstream
 * manifest repeats a part), only plain `name.txt` names so a manifest cannot point anywhere else.
 * @param {string} text - manifest body
 * @param {string} manifestUrl - where it came from
 * @returns {string[]}
 */
export function parseManifest(text, manifestUrl) {
    const base = manifestUrl.slice(0, manifestUrl.lastIndexOf('/') + 1);
    const names = [];
    for (const line of String(text).split('\n').map((l) => l.trim())) {
        if (/^[A-Za-z0-9._-]+\.txt$/.test(line) && !names.includes(line)) names.push(line);
    }
    return names.map((n) => base + n);
}

async function fetchText(url, signal) {
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${url.slice(url.lastIndexOf('/') + 1)}`);
    return response.text();
}

/**
 * Fetch a list of domains from a URL
 * @param {string} url - URL to fetch
 * @param {string} source - Source identifier
 * @returns {string[]} Array of domain strings
 */
async function fetchDomainList(url, source) {
    const controller = new AbortController();
    // A split list is several downloads (~11 MB): give it more time than one file.
    const timeout = setTimeout(() => controller.abort(), url.endsWith('.manifest.txt') ? FETCH_TIMEOUT * 3 : FETCH_TIMEOUT);

    try {
        let text;
        if (url.endsWith('.manifest.txt')) {
            // A list split into parts: every part, joined. One missing part fails the source (no half lists).
            const parts = parseManifest(await fetchText(url, controller.signal), url);
            if (!parts.length) throw new Error('the manifest lists no part files');
            text = (await Promise.all(parts.map((p) => fetchText(p, controller.signal)))).join('\n');
        } else {
            text = await fetchText(url, controller.signal);
        }

        if (source === 'discord-phishing-links') {
            // This feed used to be a bare JSON array and is now an object shaped
            // `{ "domains": [...] }`. The old `Array.isArray(x) ? x : []` quietly took
            // the empty branch, so the sync logged "Fetched 0 domains" and carried on —
            // 21,908 Discord-specific phishing domains, the ones that matter most here,
            // were silently absent from the blocklist. Accept either shape, and treat a
            // shape we don't recognise as an error rather than as "no domains".
            const parsed = JSON.parse(text);
            const domains = Array.isArray(parsed) ? parsed
                : Array.isArray(parsed?.domains) ? parsed.domains
                : null;

            if (!domains) {
                throw new Error(`unrecognised payload shape (keys: ${Object.keys(parsed || {}).join(',') || 'none'})`);
            }
            return domains;
        } else {
            // Plain text, one domain per line
            return text.split('\n').map(d => d.trim()).filter(d => d && !d.startsWith('#'));
        }
    } catch (error) {
        logger.error(`[PhishingUpdater] Failed to fetch ${source}`, { error: error.message });
        return [];
    } finally {
        clearTimeout(timeout);
    }
}

// A domain that is still on its feed is marked as seen again only once its mark is this old. Marking all ~430,000 on
// every run (every 4 hours) was two thirds of all rows the database wrote, and the 30-day prune needs nothing finer.
// source is decided first: MariaDB applies the assignments in order, and it depends on the old mark.
export const SEEN_REFRESH_DAYS = 7;

/**
 * Batch upsert domains into phishing_domains table
 * @param {Array<{domain: string, source: string}>} entries - Domains to upsert
 * @returns {number} Number of new domains inserted
 */
async function batchUpsert(entries) {
    if (entries.length === 0) return 0;

    // MariaDB reports affectedRows = 1 for BOTH an insert and an update on
    // INSERT … ON DUPLICATE KEY UPDATE — it never returns the 2-for-update value the
    // MySQL docs describe. The old arithmetic here (affectedRows - (len*2 - affectedRows))
    // therefore evaluated to 0 on every batch, so "~N new" in the summary log was always
    // zero no matter how many domains were genuinely added. Count the table instead.
    // Aliased `total_before`, not `before` — BEFORE is a reserved word in MariaDB and an
    // unquoted alias is a syntax error, not a warning.
    const [[{ total_before: before }]] = await pool.execute(
        'SELECT COUNT(*) AS total_before FROM phishing_domains');

    for (let i = 0; i < entries.length; i += BATCH_SIZE) {
        const batch = entries.slice(i, i + BATCH_SIZE);
        const placeholders = batch.map(() => '(?, ?, NOW())').join(', ');
        const values = batch.flatMap(e => [e.domain.toLowerCase(), e.source]);

        try {
            await pool.execute(
                `INSERT INTO phishing_domains (domain, source, last_seen_at)
                 VALUES ${placeholders}
                 ON DUPLICATE KEY UPDATE
                    source = IF(source = 'manual' OR last_seen_at >= NOW() - INTERVAL ${SEEN_REFRESH_DAYS} DAY, source, VALUES(source)),
                    last_seen_at = IF(last_seen_at >= NOW() - INTERVAL ${SEEN_REFRESH_DAYS} DAY, last_seen_at, NOW())`,
                values
            );
        } catch (error) {
            logger.error('[PhishingUpdater] Batch upsert error', {
                error: error.message,
                batchStart: i,
                batchSize: batch.length
            });
        }
    }

    const [[{ total_after: after }]] = await pool.execute(
        'SELECT COUNT(*) AS total_after FROM phishing_domains');
    return Math.max(0, Number(after) - Number(before));
}

/**
 * Run the full update cycle: fetch lists → upsert → prune → reload
 */
export async function updateLists() {
    logger.info('[PhishingUpdater] Starting domain list sync...');
    const startTime = Date.now();

    // Fetch both sources
    const allEntries = [];
    const seen = new Set();
    let safeSkipped = 0;
    let tooLong = 0;
    // Sources that answered this cycle. Only their rows may age out below.
    const answered = [];

    for (const [source, url] of Object.entries(SOURCES)) {
        const domains = await fetchDomainList(url, source);
        let handled = 0;
        for (const domain of domains) {
            // ~430k domains: pause every 10k so the sync does not hold the event loop for most of a second.
            if (++handled % 10000 === 0) await new Promise((resolve) => setImmediate(resolve));
            // The same form the bots match on (host, or host/page on a shared host), so a lookup by name in the
            // database finds it. Lines stored as written before this age out with the 30-day prune.
            const normalized = listEntry(domain);
            if (!normalized || seen.has(normalized)) continue;
            // Dropped at ingest, not just at load: otherwise clearing a false
            // positive out of the table only holds until the next 4-hourly sync
            // puts it straight back.
            if (isSafeDomain(normalized)) { safeSkipped++; continue; }
            if (normalized.length > MAX_DOMAIN_LENGTH) { tooLong++; continue; }
            seen.add(normalized);
            allEntries.push({ domain: normalized, source });
        }
        // A healthy feed never returns nothing. Zero means the fetch failed or the
        // payload changed shape under us — both of which previously logged at info level
        // and looked exactly like a normal cycle.
        if (domains.length === 0) {
            logger.error(`[PhishingUpdater] Source "${source}" returned 0 domains — the feed is down or its format changed`);
        } else {
            logger.info(`[PhishingUpdater] Fetched ${domains.length} domains from ${source}`);
            answered.push(source);
        }
    }

    if (allEntries.length === 0) {
        logger.warn('[PhishingUpdater] No domains fetched — skipping update');
        return;
    }

    // Upsert all domains
    const newCount = await batchUpsert(allEntries);

    // Evict never-flag domains that an earlier sync already wrote. Without this
    // they sit in the table serving deletions for the 30 days it takes the stale
    // prune below to reach them.
    try {
        // The built-in list plus approved disputes (core/domain-reports.js), which the feeds keep re-adding.
        const safeList = [...SAFE_DOMAINS, ...overrideSafeDomains()];
        const [safeResult] = await pool.query(
            'DELETE FROM phishing_domains WHERE domain IN (?)', [safeList]
        );
        if (safeResult.affectedRows > 0) {
            logger.info(`[PhishingUpdater] Removed ${safeResult.affectedRows} never-flag domains from the table`);
        }
    } catch (error) {
        logger.error('[PhishingUpdater] Safe-domain eviction error', { error: error.message });
    }

    // Prune stale domains (not seen in 30 days, excluding manual entries) — only from sources that answered this
    // cycle. A feed that is down (phishing-database 404ed from 2026-12-21) refreshes none of its rows, so a plain
    // 30-day prune would delete its whole list a month into the outage.
    try {
        const [pruneResult] = await pool.query(
            `DELETE FROM phishing_domains WHERE last_seen_at < DATE_SUB(NOW(), INTERVAL 30 DAY) AND source != 'manual' AND source IN (?)`,
            [answered]
        );
        if (pruneResult.affectedRows > 0) {
            logger.info(`[PhishingUpdater] Pruned ${pruneResult.affectedRows} stale domains`);
        }
    } catch (error) {
        logger.error('[PhishingUpdater] Prune error', { error: error.message });
    }

    // Every process that keeps the list in memory loads it again: this one now, the custom-bot workers when
    // the message reaches them.
    await reloadPhishingList();

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    logger.info(`[PhishingUpdater] Synced ${allEntries.length} domains (${newCount} new) in ${elapsed}s${safeSkipped ? ` — dropped ${safeSkipped} never-flag domains` : ''}${tooLong ? `, ${tooLong} over ${MAX_DOMAIN_LENGTH} chars` : ''}`);
}

/**
 * Start the phishing list updater
 * Runs every 4 hours, initial run 10 seconds after startup
 */
export function startPhishingListUpdater() {
    if (isInitialized) {
        logger.debug('[PhishingUpdater] Already initialized, skipping');
        return;
    }

    isInitialized = true;
    logger.info('[PhishingUpdater] Initializing phishing list updater...');

    // Schedule every 4 hours
    scheduledTask = cron.schedule('0 */4 * * *', async () => {
        try {
            await updateLists();
        } catch (error) {
            logger.error('[PhishingUpdater] Scheduled update error', {
                error: error.message,
                stack: error.stack
            });
        }
    }, { name: 'phishing-lists' });

    scheduledTask.start();
    logger.info('[PhishingUpdater] Scheduler started — updating every 4 hours');

    // Initial run after 10 seconds
    setTimeout(async () => {
        try {
            logger.info('[PhishingUpdater] Running initial domain sync...');
            await updateLists();
        } catch (error) {
            logger.error('[PhishingUpdater] Initial sync error', { error: error.message });
        }
    }, 10000);
}

/**
 * Stop the phishing list updater
 */
export function stopPhishingListUpdater() {
    if (scheduledTask) {
        scheduledTask.stop();
        logger.info('[PhishingUpdater] Scheduler stopped');
    }
    isInitialized = false;
}
