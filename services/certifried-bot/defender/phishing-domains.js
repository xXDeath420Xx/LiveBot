/**
 * Phishing/scam domain matcher for the Kick Defender.
 *
 * Loads the shared phishing_domains table (~391K rows, community-synced every
 * 4h by the Discord side) PLUS the Kick-specific kbd_malicious_sites list into
 * a long-lived in-memory Set — NOT the 60s banlist cache, which is sized for a
 * small list. Refreshed on an interval. What counts as listed (a site above the
 * host too; never a shared host by itself) is matchListed in core/safe-domains.js,
 * the rule the Discord side uses. Only processes that read chat load the list; the
 * managers' page asks the database (checkDomain).
 */
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
// Never flag these, even if a community list contains them. Shared with the
// Discord manager rather than mirrored — the mirrored copy drifted, so a domain
// cleared on Discord was still being deleted on Kick.
import { isSafeDomain, normalizeHost, listEntry, listNames, matchListed } from '../../../core/safe-domains.js';

const REFRESH_MS = 4 * 60 * 60 * 1000; // 4h, matching the Discord sync cadence
let domainSet = new Set();   // the community lists
let siteSet = new Set();     // added by the managers: their decision, so it counts on a shared host as well
let loaded = false;
let refreshTimer = null;
/** Rows handled between pauses while the list is rebuilt. */
export const LOAD_SLICE = 10000;

function normalize(domain) {
    let d = String(domain).toLowerCase().trim();
    if (d.startsWith('www.')) d = d.slice(4);
    return d;
}

export async function loadDomains() {
    try {
        const set = new Set();
        const [phish] = await pool.execute('SELECT domain FROM phishing_domains');
        let handled = 0;
        for (const r of phish) {
            // ~431k rows: pause every LOAD_SLICE so the rebuild does not hold the event loop for most of a second.
            if (++handled % LOAD_SLICE === 0) await new Promise((resolve) => setImmediate(resolve));
            const d = listEntry(r.domain);
            if (d && !isSafeDomain(d)) set.add(d);
        }
        const sites = await managerSites();
        domainSet = set;
        siteSet = sites;
        loaded = true;
        logger.info(`[KBD Phishing] Loaded ${size()} domains into memory`);
    } catch (error) {
        logger.error('[KBD Phishing] Failed to load domains', { error: error.message });
    }
}

/** Kick-specific manual additions (managers add via dashboard / chat): URIs or bare domains, as bare hosts. */
async function managerSites() {
    const [rows] = await pool.execute('SELECT uri FROM kbd_malicious_sites');
    return new Set(rows.map((r) => normalizeHost(r.uri)).filter((h) => h && !isSafeDomain(h)));
}

/** Start the periodic refresh (idempotent). Call once at bot startup. */
export function startDomainRefresh() {
    if (refreshTimer) return;
    loadDomains();
    refreshTimer = setInterval(loadDomains, REFRESH_MS);
    if (typeof refreshTimer.unref === 'function') refreshTimer.unref();
}

// A bare host name in chat ("free-nitro.xyz", "www.bad.co/claim"): labels of letters, digits and hyphens, at least
// one dot, ending in an alphabetic TLD. Only used for list lookups (H-697).
const BARE_HOST_RE = /(?:^|[\s(<"'\[])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24})(?=$|[\s/)>"'\],.!?:;])/gi;

/**
 * Extract unique {domain,url} from message content. http(s) URLs as before (mirrors the Discord manager), plus
 * bare host names with `bare: true` (H-697). Callers must only match bare hosts against the known list.
 */
export function extractDomains(content) {
    const text = content || '';
    const seen = new Set();
    const out = [];
    for (const rawUrl of text.match(/https?:\/\/[^\s<>]+/gi) || []) {
        try {
            const domain = normalize(new URL(rawUrl).hostname);
            if (!seen.has(domain)) { seen.add(domain); out.push({ domain, url: rawUrl }); }
        } catch { /* malformed URL — skip */ }
    }
    const withoutUrls = text.replace(/https?:\/\/[^\s<>]+/gi, ' ');
    for (const m of withoutUrls.matchAll(BARE_HOST_RE)) {
        const domain = normalize(m[1].toLowerCase());
        if (!seen.has(domain)) { seen.add(domain); out.push({ domain, url: m[1], bare: true }); }
    }
    return out;
}

/** The listed name that covers a host (itself, or a site it is part of), or null. */
function listedName(host, url = '') {
    if (isSafeDomain(host)) return null;
    return listNames(host).find((name) => siteSet.has(name)) ?? matchListed(host, (name) => domainSet.has(name), url).listed;
}

/**
 * Return the first flagged domain found in the message, or null.
 * Matches the exact domain and any parent domain (sub.bad.com → bad.com).
 * Cheap-exits when the message has no URL.
 */
export function findPhishingDomain(content) {
    // Cheap exit: no dot, no URL or host name to check.
    if (!loaded || !content || content.indexOf('.') === -1) return null;
    for (const { domain, url } of extractDomains(content)) {
        const hit = listedName(domain, url);
        if (hit) return hit;
    }
    return null;
}

/**
 * Dashboard search: is a raw domain/URL blocked? Mirrors findPhishingDomain's
 * exact + parent-domain matching so the console answer matches enforcement.
 * Returns { blocked, matched, safe } — `safe` flags an explicit allowlist hit.
 */
export function isDomainBlocked(input) {
    if (!loaded || !input) return { blocked: false, matched: null, safe: false };
    return answerFor(normalizeHost(input), listedName(normalizeHost(input), String(input)));
}

const answerFor = (host, matched) => (isSafeDomain(host)
    ? { blocked: false, matched: null, safe: true }
    : { blocked: !!matched, matched: matched ?? null, safe: false });

/**
 * isDomainBlocked for any process: where the list is not in memory (the website) the database answers.
 * @returns {Promise<{ blocked:boolean, matched:string|null, safe:boolean } | null>} null = cannot be checked right now
 */
export async function checkDomain(input) {
    if (loaded) return isDomainBlocked(input);
    const host = normalizeHost(input);
    const { lookupListed } = await import('../../../core/phishing-detection-manager.js');
    const [sites, list] = await Promise.all([managerSites().catch(() => null), lookupListed(host, String(input))]);
    if (!sites || !list.available) return null;
    return answerFor(host, listNames(host).find((name) => sites.has(name)) ?? list.listed);
}

// Test/maintenance helpers.
export function _setDomainsForTest(domains) { domainSet = new Set(domains.map(normalize)); siteSet = new Set(); loaded = true; }
export function size() { return domainSet.size + siteSet.size; }
