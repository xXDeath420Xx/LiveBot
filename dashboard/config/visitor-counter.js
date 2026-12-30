/*
 * Cloudflare's visitor counter (Web Analytics), switched on by the owner on 29 December 2026. Cloudflare adds its script to
 * the HTML pages on the way out; it belongs on the public pages only (content/sitemap.js). It reports the page's address, and
 * other addresses are nobody's business: a server's settings, an overlay's private key, an invitation. So every other page says
 * no-transform, which Cloudflare takes as "add nothing" (developers.cloudflare.com/web-analytics/faq), and the security policy
 * lets the script run nowhere else. /privacy ("Third-Party Services") and /legal/data say what it collects.
 */
import { sitemapPaths } from '../content/sitemap.js';

export const COUNTER_SOURCE = 'https://static.cloudflareinsights.com';
const COUNTED = new Set(sitemapPaths());

export const isCounted = (req) => (req.method === 'GET' || req.method === 'HEAD') && COUNTED.has(String(req.path).replace(/(.)\/+$/, '$1'));

/** For helmet's scriptSrc: the counter's address on a counted page, nothing new on any other. */
export const counterSource = (req) => (isCounted(req) ? COUNTER_SOURCE : "'self'");

/**
 * After helmet. On a counted page: Cloudflare takes a report only when it says which page it is about, and helmet's no-referrer
 * leaves that out; same-origin tells it to this site and to no other. On any other page: no-transform, added as the answer goes
 * out, after whatever the page said about caching.
 */
export function counterHeaders(req, res, next) {
    if (isCounted(req)) { res.setHeader('Referrer-Policy', 'same-origin'); return next(); }
    const { writeHead } = res;
    res.writeHead = function (...args) {
        const given = args.at(-1) && typeof args.at(-1) === 'object' && !Array.isArray(args.at(-1)) ? args.at(-1) : {};
        const header = (name) => { const k = Object.keys(given).find((x) => x.toLowerCase() === name); return String((k ? given[k] : this.getHeader(name)) ?? ''); };
        if (/^text\/html\b/i.test(header('content-type')) && !/no-transform/i.test(header('cache-control'))) {
            const value = [header('cache-control'), 'no-transform'].filter(Boolean).join(', ');
            for (const k of Object.keys(given)) if (k.toLowerCase() === 'cache-control') delete given[k];
            this.setHeader('Cache-Control', value);
        }
        return writeHead.apply(this, args);
    };
    return next();
}

export default { isCounted, counterSource, counterHeaders, COUNTER_SOURCE };
