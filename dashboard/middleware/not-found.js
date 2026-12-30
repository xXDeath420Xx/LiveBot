/**
 * What the dashboard does with a request no route answered.
 *
 * Express's built-in answer is a bare "Cannot GET /path" on a white page, which is what a signed-in
 * admin saw for /manage/<id>/logging: the manage pages are one route, /manage/:guildId?page=<page>,
 * and nothing answers the path form /manage/<id>/<page> that bot messages, guides and hand-typed
 * links use. This turns those into the page they name and gives everything else a real 404 page.
 *
 * It is wired as the `next` callback of the app itself (dashboard/server.js, at listen), not as a
 * last app.use(): about 80 routers are mounted from dynamic imports that finish after startup, so a
 * trailing app.use() would sit in front of them. The callback runs only when every layer, however
 * late it was added, has passed on the request.
 */

const MANAGE_PATH = /^\/manage\/(\d{17,20})\/([a-z0-9][a-z0-9-]*)\/?$/i;

/** Pages whose path is also the address of an old data endpoint (dashboard/routes/features). */
export const DATA_PATHS = Object.freeze(['weather', 'achievements', 'confessions', 'serverstats', 'emojistats', 'sticky', 'timecapsules', 'event-schedule']);

/**
 * Somebody who opens /manage/<id>/achievements in the browser gets the page. The data endpoint of the same name answered first, so they
 * saw raw text; the page's own requests (which do not ask for HTML) still reach it. Mounted before those routes.
 */
export function pageBeforeData(req, res, next) {
    const m = /^\/manage\/(\d{15,25})\/([a-z0-9-]+)\/?$/.exec(req.path);
    if (!m || !DATA_PATHS.includes(m[2]) || !['GET', 'HEAD'].includes(req.method)) return next();
    if (req.headers['sec-fetch-dest'] !== 'document' && !/\btext\/html\b/.test(String(req.headers.accept || ''))) return next();
    return res.redirect(302, managePathTarget(req.path, req.originalUrl.slice(req.originalUrl.indexOf('?') >>> 0), new Set(DATA_PATHS)));
}

/**
 * Where a path-form manage link should go, or null.
 *   /manage/<id>/logging          -> /manage/<id>?page=logging
 *   /manage/<id>/update-logging   -> /manage/<id>?page=logging   (a form endpoint opened by GET: reload, a pasted link)
 *   /manage/<id>/overview         -> /manage/<id>
 * Other query parameters are kept; a stray ?page= in the original is replaced by the path's page.
 *
 * @param {string} pathname  req.path
 * @param {string} search    the query string, with or without the leading '?'
 * @param {Set<string>} pages  every page ?page= accepts (pageSet())
 */
export function managePathTarget(pathname, search, pages) {
    const m = MANAGE_PATH.exec(String(pathname || ''));
    if (!m) return null;
    const [, guildId] = m;
    const seg = m[2].toLowerCase();
    let page = null;
    if (seg === 'overview') page = 'overview';
    else if (pages.has(seg)) page = seg;
    else if (seg.startsWith('update-') && pages.has(seg.slice(7))) page = seg.slice(7);
    if (!page) return null;

    const rest = new URLSearchParams(String(search || '').replace(/^\?/, ''));
    rest.delete('page');
    const params = page === 'overview' ? rest : new URLSearchParams([['page', page], ...rest]);
    const qs = params.toString();
    return `/manage/${guildId}${qs ? `?${qs}` : ''}`;
}

/**
 * Every page the manage view accepts as ?page=: the sidebar pages (static and spec-generated),
 * the template's own pageMap (pages reached from inside other pages) and the old names in
 * PAGE_ALIASES. Built from the same sources as the sidebar and the settings search.
 */
export function pageSet({ nav = [], pageMap = [], aliases = {} } = {}) {
    const out = new Set();
    for (const section of nav) for (const item of section.items || []) if (item?.page) out.add(String(item.page));
    for (const entry of pageMap) if (entry?.page) out.add(String(entry.page));
    for (const key of Object.keys(aliases || {})) out.add(String(key));
    return out;
}

/**
 * The app's final callback: (req, res) => (err) => void.
 * @param {object} o
 *   getPages  () => Promise<Set<string>>  (called once, then kept; pages only change on a deploy)
 *   wantsJson (req) => boolean            (the dashboard's own fetch()/JSON detection)
 *   logger
 */
export function makeFinalHandler({ getPages, wantsJson = () => false, logger = console } = {}) {
    let pagesPromise = null;
    const pages = () => {
        if (!pagesPromise) {
            pagesPromise = Promise.resolve().then(getPages).catch((error) => {
                logger.warn?.('[Dashboard] page list for path links failed; retrying on the next request', { error: error?.message });
                pagesPromise = null;
                return new Set();
            });
        }
        return pagesPromise;
    };

    const send404 = (req, res) => {
        if (wantsJson(req)) return res.status(404).json({ error: 'not_found' });
        res.status(404).render('error-tailwind', {
            user: req.user || null,
            statusCode: 404,
            error: "There's no page at this address. It may have moved, or the link has a typo.",
        }, (renderErr, html) => {
            if (renderErr) return res.type('text/plain').send('Not found');
            res.send(html);
        });
    };

    return (req, res) => async (err) => {
        // Nothing can be said on a response that has started: close it, as Express would.
        if (res.headersSent) { req.socket?.destroy?.(); return; }
        if (err) {
            logger.error?.('[Dashboard] unhandled error reached the end of the stack', { error: err?.message, path: req.path });
            return res.status(Number(err.status || err.statusCode) || 500).type('text/plain').send('Internal server error');
        }
        try {
            if (req.method === 'GET' || req.method === 'HEAD') {
                const q = req.originalUrl?.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
                const target = managePathTarget(req.path, q, await pages());
                if (target) return res.redirect(302, target);
            }
            return send404(req, res);
        } catch (error) {
            logger.error?.('[Dashboard] not-found handler failed', { error: error?.message, path: req.path });
            if (!res.headersSent) res.status(404).type('text/plain').send('Not found');
        }
    };
}

export default { managePathTarget, pageSet, makeFinalHandler };
