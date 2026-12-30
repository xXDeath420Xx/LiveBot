/*
 * What things are called (decided by the owner, 29 December 2026):
 *   CertiFried MultiTool  the website, the dashboard and the service as a whole
 *   CertiFried Utility    the bot in Discord: adding it, its permissions, its commands
 * Plain "CertiFried" is fine in running text, on buttons and in the logo. The apps are CertiFried Studio, the game is
 * Greenhouse Tycoon.
 *
 * A page gives its own name only; siteTitle() adds the site's. The view engine (dashboard/services/view-engine.js) hands both
 * to every view: partials/site-head.ejs uses them, and partials/site-title.ejs on pages with a <head> of their own.
 */
export const SITE_NAME = 'CertiFried MultiTool';
export const BOT_NAME = 'CertiFried Utility';

/** "Settings" -> "Settings · CertiFried MultiTool". A name that already ends in " · CertiFried", or starts with the site's, does not get it twice. */
export function siteTitle(page) {
    const own = String(page ?? '').replace(/(?:^|\s+·\s+)CertiFried(?: MultiTool)?\s*$/, '').trim();
    if (!own) return SITE_NAME;
    return own.startsWith(SITE_NAME) ? own : `${own} · ${SITE_NAME}`;
}

export default { SITE_NAME, BOT_NAME, siteTitle };
