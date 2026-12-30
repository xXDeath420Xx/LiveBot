/**
 * The pages search engines are told about (/sitemap.xml, linked from robots.txt): public, no sign-in needed, and not marked
 * noindex. tests/site-files.test.js checks that each one is a page the site serves. Pure, but for listedPaths().
 */
import { GUIDES } from './guides/index.js';

export const SITE = 'https://certifriedmultitool.com';
export const PAGES = Object.freeze([
    '/', '/commands', '/compare', '/changelog', '/status', '/donate',
    '/docs', '/docs/guides', '/docs/rpg', '/docs/open-data',
    '/studio', '/studio/how-it-works', '/studio/faq', '/studio/privacy', '/downloads/studio',
    '/schedule', '/420/obs', '/cards', '/cah', '/greenhouse',
    '/legal', '/legal/data', '/legal/voice', '/privacy', '/terms', '/eula',
]);

export const sitemapPaths = () => [...PAGES, ...GUIDES.map((g) => `/docs/guides/${g.slug}`)];

/** Pages that are only worth finding when something is on them: a query that finds it. */
const ONLY_WHEN_FILLED = Object.freeze({
    '/schedule': 'SELECT 1 FROM schedule_events WHERE is_active = 1 LIMIT 1',   // the event calendar
});

/** The pages to list now. When the database does not answer, such a page is left out until the list is asked for again. */
export async function listedPaths(db) {
    const empty = new Set();
    for (const [page, sql] of Object.entries(ONLY_WHEN_FILLED)) {
        const rows = await db.query(sql).then(([r]) => r, () => []);
        if (!rows.length) empty.add(page);
    }
    return sitemapPaths().filter((p) => !empty.has(p));
}

export function sitemapXml(paths = sitemapPaths()) {
    const url = (p) => `  <url><loc>${SITE}${encodeURI(p).replace(/&/g, '&amp;')}</loc></url>`;
    return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${paths.map(url).join('\n')}\n</urlset>\n`;
}

export default { PAGES, sitemapPaths, listedPaths, sitemapXml };
