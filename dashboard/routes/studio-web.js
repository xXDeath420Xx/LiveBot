/*
 * Studio Web (2026-11-21): CertiFried Studio's OBS side in the browser, for people who do not install the desktop app.
 *
 *   GET /studio/web          the page (signed in; signed out: Discord sign-in, then back here). ?dock=1 is the compact
 *                            layout for an OBS custom browser dock (no site header or footer).
 *
 * Studio Web hub (2026-11-22): the browser control centre that replaces StreamElements and Streamlabs. Every hub page has the
 * same navigation (views/partials/studio-web-shell-open.ejs) to its own pages and to the stream bot pages it reuses.
 *   GET /studio/web/live     Activity and chat: the live event feed with Replay, chat with delete / timeout / ban, this stream's
 *                            numbers and a chat poll. ?panel=activity|chat is one of them alone, for an OBS custom dock.
 *   GET /studio/web/alerts   your alert boxes; each opens the alert editor at /studio/web/alerts/:id
 *   GET /studio/web/layout   your layouts (several overlays on one canvas); each opens the layout editor at /studio/web/layout/:id
 *   (the two editors are the overlay settings page, served by dashboard/routes/stream-bot-overlays.js)
 *   GET /studio/web/panels   the pop-outs and docks to add to OBS, with their addresses
 * Part 2 (2026-11-22, studio-web-gaps-report.md), each reading /stream/bot/api/* (dashboard/routes/studio-web-tools.js):
 *   GET /studio/web/filters   Twitch chat filters: banned words, links and !permit, caps, symbols, repeats, length, who is skipped
 *   GET /studio/web/giveaways !join giveaways: open, close, draw (again), entry rules and the winners so far
 *   GET /studio/web/stats     this stream, 7, 30 or 90 days: counts, tips, top supporters, per day and per stream
 *   GET /studio/web/labels    every stream label's value now and its browser source / plain text address
 *   GET /studio/web/tips      tip links: the streamer's own Ko-fi, Throne, Streamlabs … pages (CertiFried never takes money)
 * These pages hold no stream bot data: they are served by the dashboard pool, and their scripts read everything live from
 * /stream/bot/api/* (the bot process, cf-edge BOT_ONLY), with the same session, CSRF and rate limits as the stream bot pages.
 *
 * Everything else uses endpoints that already exist, with the same session + CSRF checks as the Devices page:
 *   POST /stream/bot/api/devices/token { kind: 'studio', name }   the browser's own device token (shown once, kept in this
 *                                                                 browser's localStorage, revocable on Devices)
 *   POST /stream/bot/api/devices/:id/revoke                        "Turn off Studio Web in this browser"
 *   wss  /stream/bot/ws                                            the realtime channel, as a 'studio' device with client
 *                                                                 certifried-studio-web (core/stream-bot/realtime.js: the
 *                                                                 desktop app takes priority; Studio Web waits on standby)
 * The OBS password never leaves the browser: the page talks to obs-websocket on 127.0.0.1 itself.
 *
 * The page's Content-Security-Policy adds ws://127.0.0.1:* to connect-src (CSP has no syntax for an IPv6 literal) (obs-websocket on the
 * streamer's own PC) and leaves out upgrade-insecure-requests, which would rewrite those to wss:// and break them.
 * Browsers treat 127.0.0.1 as a secure context, so an https page may open ws://127.0.0.1 (Chrome and Edge ask once
 * for "local network access"). Other hosts on the LAN are mixed content and stay blocked, so the page refuses them.
 *
 * Tested in tests/studio-web-route.test.js.
 */
import express from 'express';
import crypto from 'node:crypto';
import logger from '../../utils/logger.js';

const router = express.Router();
export const STUDIO_WEB_VERSION = '1.0.0';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
export const WS_URL = (() => {
    try { return `wss://${new URL(DASHBOARD_URL).host}/stream/bot/ws`; } catch { return 'wss://certifriedmultitool.com/stream/bot/ws'; }
})();

const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

export const HUB_PAGES = Object.freeze(['live', 'alerts', 'layout', 'panels', 'filters', 'giveaways', 'stats', 'labels', 'tips']);
export const LIVE_PANELS = Object.freeze(['activity', 'chat']);

/** Signed out: Discord sign-in, then back to this page (with ?dock=1 or ?panel= kept). */
export function needStudioWebPage(req, res, next) {
    if (signedIn(req)) return next();
    const m = String(req.path || '').match(/^\/studio\/web\/([a-z]+)$/);
    const sub = m && HUB_PAGES.includes(m[1]) ? m[1] : null;
    let back = sub ? `/studio/web/${sub}` : '/studio/web';
    if (sub === 'live' && LIVE_PANELS.includes(String(req.query?.panel))) back += `?panel=${req.query.panel}`;
    else if (!sub && req.query?.dock === '1') back = '/studio/web?dock=1';
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(back));
}

/** The site CSP with obs-websocket on loopback allowed and no upgrade-insecure-requests (see the header). */
export function studioWebCsp(header, wsUrl = WS_URL) {
    let wssOrigin = '';
    try { wssOrigin = new URL(wsUrl).origin.replace(/^https:/, 'wss:'); } catch { /* keep 'self' only */ }
    const extra = ['ws://127.0.0.1:*', wssOrigin].filter(Boolean);
    const parts = String(header || "default-src 'self'").split(';').map((p) => p.trim()).filter(Boolean)
        .filter((p) => !/^upgrade-insecure-requests\b/i.test(p));
    const i = parts.findIndex((p) => /^connect-src\b/i.test(p));
    if (i >= 0) parts[i] = `${parts[i]} ${extra.filter((e) => !parts[i].split(/\s+/).includes(e)).join(' ')}`.trim();
    else parts.push(`connect-src 'self' ${extra.join(' ')}`);
    return parts.join(';');
}

/** A per-user key for this browser's saved device (so another account signed in here never uses it). */
export function storageKeyFor(userId, secret = process.env.SESSION_SECRET || 'studio-web') {
    return crypto.createHmac('sha256', String(secret)).update(`studio-web:${userId}`).digest('hex').slice(0, 16);
}

router.get('/studio/web', needStudioWebPage, (req, res) => {
    try {
        res.setHeader('Content-Security-Policy', studioWebCsp(res.getHeader('Content-Security-Policy')));
        res.setHeader('Cache-Control', 'no-store');
        const dock = req.query?.dock === '1';
        res.render('studio-web', {
            user: req.user, dock,
            page: { version: STUDIO_WEB_VERSION, wsUrl: WS_URL, userKey: storageKeyFor(req.user.id), dock,
                dockUrl: `${DASHBOARD_URL}/studio/web?dock=1`, site: DASHBOARD_URL },
        });
    } catch (err) {
        logger.error('[StudioWeb] page failed', { error: err?.message });
        if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'Studio Web could not be loaded. Try again in a minute.' });
    }
});

/** A hub page: no stream bot data in it (the page script reads /stream/bot/api/*), so it needs nothing but the session. */
function hubPage(view, data = () => ({})) {
    return (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.render(view, { user: req.user, site: DASHBOARD_URL, ...data(req) });
        } catch (err) {
            logger.error('[StudioWeb] hub page failed', { path: req.path, error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
        }
    };
}

router.get('/studio/web/live', needStudioWebPage, hubPage('studio-web-live', (req) => {
    const panel = LIVE_PANELS.includes(String(req.query?.panel)) ? String(req.query.panel) : null;
    return { panel, page: { panel } };
}));
router.get('/studio/web/alerts', needStudioWebPage, hubPage('studio-web-list', () => ({ kind: 'alerts' })));
router.get('/studio/web/layout', needStudioWebPage, hubPage('studio-web-list', () => ({ kind: 'layout' })));
router.get('/studio/web/filters', needStudioWebPage, hubPage('studio-web-filters'));
router.get('/studio/web/giveaways', needStudioWebPage, hubPage('studio-web-giveaways'));
router.get('/studio/web/stats', needStudioWebPage, hubPage('studio-web-stats'));
router.get('/studio/web/labels', needStudioWebPage, hubPage('studio-web-labels'));
router.get('/studio/web/tips', needStudioWebPage, hubPage('studio-web-tips'));
router.get('/studio/web/panels', needStudioWebPage, hubPage('studio-web-panels', () => ({
    urls: {
        activity: `${DASHBOARD_URL}/studio/web/live?panel=activity`,
        chat: `${DASHBOARD_URL}/studio/web/live?panel=chat`,
        live: `${DASHBOARD_URL}/studio/web/live`,
        studio: `${DASHBOARD_URL}/studio/web?dock=1`,
    },
})));

export default router;
