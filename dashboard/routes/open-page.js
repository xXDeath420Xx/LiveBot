/*
 * GET /open/<page>: one page of the dashboard, for whoever follows a link that cannot know their server (the guides,
 * dashboard/content/guides/pages.js). Opens it for the server they managed last (core/user-preferences.js lastServer) or for
 * their only one, and asks when there are several and none was opened before. ?choose=1 always asks.
 *
 * Nothing is read or changed here: /manage/<server> does its own access check, and the list is the one /dashboard shows.
 */
import express from 'express';
import logger from '../../utils/logger.js';
import { getPreferences } from '../../core/user-preferences.js';
import { dashboardPage } from '../content/guides/pages.js';

/** Which server to open: its id, or null to ask. A remembered server the person can no longer manage is not used. */
export function serverToOpen(servers, last) {
    const ids = servers.map((s) => String(s.id));
    if (last && ids.includes(String(last))) return String(last);
    // Right after a restart the list can be empty while the bots reconnect; /manage says so and tries again.
    if (last && !ids.length) return String(last);
    return ids.length === 1 ? ids[0] : null;
}

export function createOpenPageRouter({ guildsFor, preferencesOf = getPreferences, pageFor = dashboardPage }) {
    const router = express.Router();
    router.get('/open/:page', async (req, res, next) => {
        const page = pageFor(req.params.page);
        if (!page) return next();   // not a page of the dashboard: the site's 404
        res.set('Cache-Control', 'no-store');
        if (!(req.isAuthenticated?.() && req.user?.id)) return res.redirect(`/auth/discord?returnTo=${encodeURIComponent(`/open/${page.page}${req.query.choose === '1' ? '?choose=1' : ''}`)}`);
        const target = (id) => `/manage/${id}?page=${page.page}`;
        let servers;
        try {
            const own = new Set((req.user.guilds || []).filter((g) => g.owner === true).map((g) => String(g.id)));
            servers = (await guildsFor(req)).filter((g) => g?.id).map((g) => ({ id: String(g.id), name: String(g.name || g.id), icon: g.icon || null, own: own.has(String(g.id)) }))
                .sort((a, b) => Number(b.own) - Number(a.own) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
        } catch (error) {
            logger.error('[OpenPage] could not list the servers', { userId: req.user.id, error: error.message });
            return res.redirect('/dashboard');
        }
        const last = (await preferencesOf(req.user.id).catch(() => null))?.lastServer || null;
        const id = req.query.choose === '1' ? null : serverToOpen(servers, last);
        if (id && /^\d{15,25}$/.test(id)) return res.redirect(target(id));
        return res.render('open-page', { user: req.user, page, servers: servers.map((s) => ({ ...s, href: target(s.id), last: s.id === last })) });
    });
    return router;
}

export default createOpenPageRouter;
