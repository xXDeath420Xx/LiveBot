/*
 * Headless Chrome pointed at a URL someone typed (audit 2026-11-22 H6, the RecoCards import).
 *
 * parseRecoCardsUrl: only https://recocards.com/board/... or https://www.recocards.com/board/... — the old
 * check was a substring test, so https://evil.example/?recocards.com/board/x and
 * http://127.0.0.1:3300/?recocards.com/board/ both passed.
 *
 * guardBrowserRequests: request interception on a puppeteer page.
 *   - only http:, https:, data: and blob: requests;
 *   - a top-level navigation (main frame document) must stay on `navigationHosts`;
 *   - every http(s) request's host must resolve to public addresses only (utils/safe-fetch.js resolvePublic;
 *     results cached per host for the page's lifetime), so page script cannot reach 127.0.0.1, the private
 *     ranges, CGNAT, link-local or the metadata address. A DNS answer could still change between this check
 *     and Chrome's own lookup; that gap is small and the navigation allowlist keeps the page itself first-party.
 */
import { resolvePublic, checkUrl } from './safe-fetch.js';

export const RECOCARDS_HOSTS = Object.freeze(['recocards.com', 'www.recocards.com']);

export function parseRecoCardsUrl(raw) {
    let u;
    try { u = new URL(String(raw || '').trim()); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
    if (!RECOCARDS_HOSTS.includes(u.hostname.toLowerCase())) return null;
    if (!/^\/board\/[^/]+/.test(u.pathname)) return null;
    return u.href;
}

/** Decide one request. Exported for tests; `resolve` is resolvePublic-shaped. */
export async function browserRequestAllowed({ url, isNavigation, navigationHosts, resolve = resolvePublic, cache = new Map() }) {
    let u;
    try { u = new URL(url); } catch { return false; }
    if (u.protocol === 'data:' || u.protocol === 'blob:') return !isNavigation;
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (isNavigation && navigationHosts && !navigationHosts.includes(u.hostname.toLowerCase())) return false;
    try { checkUrl(u.href); } catch { return false; }
    const host = u.hostname;
    if (!cache.has(host)) cache.set(host, resolve(host).then(() => true, () => false));
    return cache.get(host);
}

export async function guardBrowserRequests(page, { navigationHosts = null, resolve = resolvePublic, log = null } = {}) {
    const cache = new Map();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
        const isNavigation = req.isNavigationRequest() && req.frame() === page.mainFrame();
        browserRequestAllowed({ url: req.url(), isNavigation, navigationHosts, resolve, cache })
            .then((ok) => {
                if (ok) return req.continue();
                log?.(`[browser-guard] blocked ${req.url().slice(0, 200)}`);
                return req.abort('blockedbyclient');
            })
            .catch(() => req.abort('blockedbyclient').catch(() => {}));
    });
}

export default { parseRecoCardsUrl, guardBrowserRequests, browserRequestAllowed, RECOCARDS_HOSTS };
