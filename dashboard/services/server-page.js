/*
 * Which page /manage/<server>?page=<name> shows.
 *
 *   serverPage(name) -> { page }                 a page we have ('overview' for none), shown as asked
 *                       { page, goTo }           an old name, a menu word or a good guess: goTo(guildId, query) is its address
 *                       { page: null, missing }  no page like it: { name, near: [{ page, title, desc, place }] } for
 *                                                partials/manage/_no-such-page.ejs
 *
 * The names are compared in core/site-places.js (findServerPage). Tested in tests/server-page-names.test.js.
 */
import { buildManageNav, manageAreas, PAGE_ALIASES } from '../../core/manage-nav.js';
import { FEATURE_SPECS } from '../../core/feature-config-spec.js';
import { findServerPage } from '../../core/site-places.js';

/** What the manage route shows when there is no such page (never a page of the menu). */
export const NO_SUCH_PAGE = 'no-such-page';

let areas = null;   // the same for every server and every request
const menu = () => (areas ||= manageAreas(buildManageNav(FEATURE_SPECS)));
/** Pages about a server that have an address of their own instead of ?page=. */
const OWN_ADDRESS = new Set(['twitch-analytics', 'api-overview', 'cah-config']);
const listed = (name) => menu().some((a) => a.groups.some((g) => g.items.some((it) => it.page === name)));

export function serverPage(name) {
    const asked = Array.isArray(name) ? String(name[0] ?? '') : String(name ?? '');
    if (!asked || asked === 'overview') return { page: 'overview' };
    if (listed(asked) || Object.hasOwn(PAGE_ALIASES, asked)) return { page: asked };
    if (OWN_ADDRESS.has(asked)) return { page: asked, goTo: (guildId) => `/manage/${encodeURIComponent(guildId)}/${asked}` };
    const { page, anchor, near } = findServerPage(asked, { areas: menu(), aliases: PAGE_ALIASES });
    if (!page) return { page: null, missing: { name: asked.trim().slice(0, 60), near } };
    return {
        page,
        // The rest of the address (a setting to jump to, a tab) goes along.
        goTo(guildId, query = {}) {
            const rest = new URLSearchParams();
            if (page !== 'overview') rest.set('page', page);
            for (const [k, v] of Object.entries(query)) if (k !== 'page' && typeof v === 'string') rest.set(k, v);
            const q = rest.toString();
            return `/manage/${encodeURIComponent(guildId)}${q ? `?${q}` : ''}${anchor ? `#${anchor}` : ''}`;
        },
    };
}

export default { serverPage, NO_SUCH_PAGE };
