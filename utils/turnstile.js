/*
 * Cloudflare Turnstile for the public forms that had no bot protection (2026-11-21):
 *   - signing a birthday card as a guest   POST /card/:shareToken/sign   (signed-in people are not asked)
 *   - unlocking a password-protected card  POST /card/:shareToken/unlock (password guessing)
 *   - the Stream Team application          POST /api/public/stream-team/apply (it also has a honeypot and a rate limit)
 *
 * The site key is public (widget "CertiFried public forms", managed mode, certifriedmultitool.com and www).
 * The secret is TURNSTILE_SECRET_KEY in .env; it was created through the Cloudflare API and never printed.
 * Without the secret (staging runs offline, tests) every check passes and the widget is not shown.
 * If Cloudflare's siteverify cannot be reached, the request is let through and logged: a Cloudflare outage
 * must not close the forms (the edge rate limit and the app's own limits still apply).
 */
import logger from './logger.js';

export const DEFAULT_SITE_KEY = '0x4AAAAAAGLdhyBVHIoDDUgP';
export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
export const TOKEN_FIELD = 'cf-turnstile-response';

export const turnstileEnabled = () => Boolean(process.env.TURNSTILE_SECRET_KEY);
/** The site key for views, or null when Turnstile is off (the template then renders no widget). */
export const turnstileSiteKey = () => (turnstileEnabled() ? (process.env.TURNSTILE_SITE_KEY || DEFAULT_SITE_KEY) : null);

/**
 * Checks one token with Cloudflare. Resolves { ok, skipped?, reason? }.
 * fetchImpl is injectable for tests.
 */
export async function verifyTurnstile(token, remoteip, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
    const secret = process.env.TURNSTILE_SECRET_KEY;
    if (!secret) return { ok: true, skipped: true };
    if (typeof token !== 'string' || !token || token.length > 2048) return { ok: false, reason: 'missing' };
    const body = new URLSearchParams({ secret, response: token });
    if (remoteip) body.set('remoteip', String(remoteip));
    let data;
    try {
        const r = await fetchImpl(SITEVERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(timeoutMs) });
        data = await r.json();
    } catch (err) {
        logger.warn('[Turnstile] siteverify unreachable, letting the request through', { error: err?.message });
        return { ok: true, skipped: true, reason: 'unreachable' };
    }
    if (data && data.success === true) return { ok: true };
    return { ok: false, reason: (data && Array.isArray(data['error-codes']) && data['error-codes'].join(',')) || 'rejected' };
}

const clientIp = (req) => req.headers['cf-connecting-ip'] || req.ip;
const tokenOf = (req) => (req.body && typeof req.body === 'object' ? req.body[TOKEN_FIELD] : undefined);

/**
 * Express middleware for /card: checks guest signing and unlocking. Everything else passes untouched.
 * Mount with app.use('/card', turnstileCardGuard).
 */
export function turnstileCardGuard(req, res, next) {
    if (req.method !== 'POST' || !turnstileEnabled()) return next();
    const m = req.path.match(/^\/([^/]+)\/(sign|unlock)$/);
    if (!m || (m[2] === 'sign' && req.user)) return next();
    verifyTurnstile(tokenOf(req), clientIp(req)).then((v) => {
        if (v.ok) return next();
        logger.info('[Turnstile] card form refused', { action: m[2], reason: v.reason });
        if (m[2] === 'unlock') return res.redirect(`/card/${encodeURIComponent(m[1])}?error=verification`);
        return res.status(403).json({ error: 'Please complete the "I am human" check and try again.' });
    }).catch(next);
    return undefined;
}

/** Same check for a JSON API route; answers 403 { error } when it fails. */
export function requireTurnstile(req, res, next) {
    if (!turnstileEnabled()) return next();
    verifyTurnstile(tokenOf(req), clientIp(req)).then((v) => {
        if (v.ok) return next();
        logger.info('[Turnstile] form refused', { path: req.path, reason: v.reason });
        return res.status(403).json({ error: 'Please complete the "I am human" check and try again.' });
    }).catch(next);
}
