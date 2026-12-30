import crypto from 'crypto';
import logger from './logger.js';

const CSRF_TOKEN_LENGTH = 32;
const CSRF_HEADER_NAME = 'x-csrf-token';
const CSRF_BODY_FIELD = '_csrf';

/**
 * Generate a secure CSRF token
 * @returns {string} Random hex token
 */
function generateToken() {
    return crypto.randomBytes(CSRF_TOKEN_LENGTH).toString('hex');
}

/**
 * Does `path` fall under an exempt entry? Exact match or a whole path segment below it ('/webhooks/kofi' covers
 * '/webhooks/kofi/<token>' but not '/webhooks/kofiX'); an entry ending in '/' covers everything below it.
 * (Audit 2026-11-22 M1: the old startsWith match let '/card' exempt '/cards…' and '/api/status' exempt
 * '/api/status-anything'.)
 */
export function pathIsExempt(path, ignorePaths) {
    const p = String(path || '');
    return ignorePaths.some((e) => (e.endsWith('/') ? p.startsWith(e) : (p === e || p.startsWith(`${e}/`))));
}

/** Cookie names present on the raw request (no parsing of values). */
function cookieNames(req) {
    const header = req.headers?.cookie;
    if (!header) return new Set();
    return new Set(String(header).split(';').map((c) => c.split('=')[0].trim()).filter(Boolean));
}

/**
 * The Origin of a state-changing request must be this site when the browser names one (audit 2026-11-22 M1).
 * SameSite=Lax treats every *.certifriedmultitool.com host as the same site, so a page on another subdomain
 * could post with the admin's cookie; its Origin gives it away. 'null' (sandboxed frames, no-referrer pages)
 * and a missing Origin are left to the token check.
 */
export function originAllowed(req, extraOrigins = []) {
    const origin = req.headers?.origin;
    if (!origin || origin === 'null') return true;
    let o;
    try { o = new URL(origin); } catch { return false; }
    const host = String(req.headers?.host || '').toLowerCase();
    if (host && o.host.toLowerCase() === host) return true;
    return extraOrigins.some((x) => { try { return new URL(x).origin === o.origin; } catch { return false; } });
}

/**
 * CSRF protection middleware
 * Generates and validates CSRF tokens for state-changing requests
 *
 * ambientCookies: the cookies a browser attaches by itself that carry authority (the session, the card-owner
 * cookie). A request with none of them has nothing a forged request could borrow (an embedded card in a
 * third-party iframe, where SameSite=Lax cookies are not sent), so it is not checked; one with any of them is.
 */
export function csrfProtection(options = {}) {
    const {
        ignoreMethods = ['GET', 'HEAD', 'OPTIONS'],
        ignorePaths = [],
        ambientCookies = null,
        allowedOrigins = [],
    } = options;

    return (req, res, next) => {
        // Skip CSRF for safe methods
        if (ignoreMethods.includes(req.method)) {
            // Ensure token exists in session for forms
            if (!req.session.csrfToken) {
                req.session.csrfToken = generateToken();
            }
            // Make token available to templates
            res.locals.csrfToken = req.session.csrfToken;
            return next();
        }

        // Skip CSRF for ignored paths (webhooks, capability URLs)
        if (pathIsExempt(req.path, ignorePaths)) {
            return next();
        }

        if (!originAllowed(req, allowedOrigins)) {
            logger.warn('[CSRF] Cross-origin request refused', { path: req.path, origin: String(req.headers.origin).slice(0, 100), ip: req.ip });
            return res.status(403).json({ error: 'Cross-origin request refused.' });
        }

        if (Array.isArray(ambientCookies)) {
            const names = cookieNames(req);
            if (!ambientCookies.some((c) => names.has(c))) return next();
        }

        // Get token from session
        const sessionToken = req.session?.csrfToken;
        if (!sessionToken) {
            logger.warn('[CSRF] No session token found', { path: req.path, ip: req.ip });
            return res.status(403).json({ error: 'CSRF token missing. Please refresh the page.' });
        }

        // Get token from request (header, body, or ?_csrf= for multipart forms whose body is parsed later)
        const raw = req.headers[CSRF_HEADER_NAME] || req.body?.[CSRF_BODY_FIELD] || req.query?.[CSRF_BODY_FIELD];
        const requestToken = Array.isArray(raw) ? raw[0] : raw;

        if (!requestToken || typeof requestToken !== 'string') {
            logger.warn('[CSRF] No request token provided', { path: req.path, ip: req.ip });
            return res.status(403).json({ error: 'CSRF token not provided. Please refresh the page.' });
        }

        // Timing-safe comparison
        try {
            const valid = requestToken.length === sessionToken.length &&
                         crypto.timingSafeEqual(
                             Buffer.from(requestToken),
                             Buffer.from(sessionToken)
                         );

            if (!valid) {
                logger.warn('[CSRF] Token mismatch', { path: req.path, ip: req.ip });
                return res.status(403).json({ error: 'Invalid CSRF token. Please refresh the page.' });
            }
        } catch (error) {
            logger.warn('[CSRF] Token comparison error', { path: req.path, error: error.message });
            return res.status(403).json({ error: 'Invalid CSRF token' });
        }

        next();
    };
}

/**
 * Generate CSRF token for forms - add to res.locals
 * Use this for pages that need the token in their forms
 */
export function csrfToken(req, res, next) {
    if (!req.session.csrfToken) {
        req.session.csrfToken = generateToken();
    }
    res.locals.csrfToken = req.session.csrfToken;
    next();
}

/**
 * Get current CSRF token from session (for API responses)
 */
export function getCsrfToken(req) {
    if (!req.session.csrfToken) {
        req.session.csrfToken = generateToken();
    }
    return req.session.csrfToken;
}

/**
 * End the page token: a page that was open before this cannot save any more ("Please refresh the page"), the page being answered
 * gets the new one. For a session that starts to stand for something else (core/stream-bot/activity/editors.js).
 */
export function renewCsrfToken(req, res) {
    delete req.session.csrfToken;
    res.locals.csrfToken = getCsrfToken(req);
}

export default {
    csrfProtection,
    csrfToken,
    getCsrfToken,
    renewCsrfToken,
    pathIsExempt,
    originAllowed,
};
