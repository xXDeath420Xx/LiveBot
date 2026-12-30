/**
 * One address for the site. www.<our name> showed the same pages, but Discord, Twitch, Kick and Google always send people back to the address without
 * www after a sign-in, and there the browser knows nothing of the sign-in that was started on www: it ended on the home page, still signed out, without
 * a word (WEB-1, 2026-12-29). Page visits on www go to the same page without it; everything else (pictures, data, posts) is answered where it is.
 */
export const siteHost = (env = process.env) => {
    try { return new URL(env.DASHBOARD_CALLBACK_URL || env.DISCORD_CALLBACK_URL || '').host.toLowerCase(); } catch { return ''; }
};

const isPageVisit = (req) => req.headers['sec-fetch-dest'] === 'document' || /\btext\/html\b/.test(String(req.headers.accept || '')) || /^\/(?:[a-z-]+\/)?auth\//.test(req.path || req.url);

export function oneAddress({ host = siteHost() } = {}) {
    const www = host ? `www.${host}` : null;   // only our own name is ever redirected to: the Host header is the visitor's to choose
    return (req, res, next) => {
        if (!www || String(req.headers.host || '').toLowerCase() !== www) return next();
        if ((req.method !== 'GET' && req.method !== 'HEAD') || !isPageVisit(req)) return next();
        res.set('Cache-Control', 'public, max-age=3600');
        return res.redirect(301, `https://${host}${req.originalUrl}`);
    };
}
