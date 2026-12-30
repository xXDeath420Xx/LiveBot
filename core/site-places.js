/*
 * The menus of the website, by place.
 *
 * You work on one place at a time: a Discord server, your channels (Twitch, Kick and YouTube together) or the Studio app,
 * and the menu is that place's menu. Every page keeps its address; this only says where it is listed. A server's menu
 * comes from core/manage-nav.js (manageAreas). Pure; tests/site-places.test.js checks that every page is listed, once.
 *
 *   layoutLocals(path, { prefs, owner, editing })   what the templates need for one request (server.js, services/site-frame.js)
 *   menusUpdate(choice, { owner })                  what to save when somebody picks the new or the old menus
 *   CHANNEL_MENU, channelMenuFor(pages)      the menu of your channels, whole or only the pages an editor was given
 *   ownChannelMenu({ ownVoice })             what somebody sees on their own channels: without the page that is by invitation only
 *   placeOf(path), channelPage(path)         what an address is about, and which listed page it belongs to
 *   findServerPage(name, { areas })          which page of a server somebody means who typed ?page=<name>
 *
 * ## Who has them
 * FOR_EVERYBODY false: only a bot owner who switched them on for themselves (preference newLayout), to try them on the live site.
 * True: everybody who is signed in. Turning it to true is the launch; newLayout can then go from core/user-preferences.js.
 *
 * ## The old layout, until OLD_LAYOUT_ENDS
 * Once everybody who is signed in has these menus: until that day (00:00 UTC) a person can go back to the old ones: with the line that
 * is on every page in the first week (EVERYBODY_SINCE) and on /home after it, in the menu behind their picture, or in Settings
 * under Appearance (user preference oldLayout, core/user-preferences.js). From then on the date alone ends it, nothing
 * has to be changed. What is only there for the old layout, and can be deleted after it:
 *   - here: OLD_LAYOUT_ENDS, oldLayoutOpen, EVERYBODY_SINCE, the oldLayout / layoutSwitchUntil / layoutNoteEverywhere locals; the preferences oldLayout and
 *     menusNoteClosed (core/user-preferences.js, POST /api/me/preferences in server.js); views/partials/layout-note.ejs with its
 *     includes (home-places.ejs, servers-tailwind.ejs, partials/site-header-places.ejs with the button in the account menu), its part of js/places.js and css/cf-site.css (.cfs-layout-note), and
 *     the row "Old layout" in settings-tailwind.ejs
 *   - views/partials/site-header.ejs: the links of the signed-in half (Dashboard button, account menu, drawer); what stays
 *     there is the header of people who are not signed in
 *   - the tabs in views/stream-bot/_tabs.ejs (the guides above them stay), _swGroups in views/partials/studio-web-shell-open.ejs, and every
 *     `if (locals.newLayout)` in stream.ejs, stream-bot/_head.ejs, _foot.ejs and studio-web-shell-open.ejs (keep the first half)
 *   - views/manage-tailwind.ejs: the .navbar and .mobile-menu with their styles and script, .cf-mobilebar, #cfSidenavBackdrop, the
 *     include of partials/manage/_server-switcher.ejs (and that file), #cfSidenavSearch with the script below it, both older
 *     menus in .cf-sidenav-nav; `areas` is then always there. Their rules in css/cf-manage.css and css/cf-ui.css (.mobile-menu),
 *     and "sidebar drawer" and "Scroll-spy" in js/cf-manage.js
 *   - uiSectionOrder in server.js with resolveSectionOrder (core/user-preferences.js): the areas only use what somebody arranged
 *   - the redirect to /dashboard in routes/home.js, `menus: 'old'` in scripts/theme-audit/pages.mjs, and the tests that say
 *     "old layout"
 * The old names of pages (`was` below, the section names in core/manage-nav.js) stay: the search finds a page by them.
 */
const page = ([href, label, was = '']) => Object.freeze({ href, label, was });
const section = (key, label, about, pages) => Object.freeze({ key, label, about, pages: Object.freeze(pages.map(page)) });

/** The third entry of a page is where and under which name it was in the old menus, when that is not in its new name. */
export const CHANNEL_MENU = Object.freeze([
    section('overview', 'Overview', 'What is happening on your channels.', [['/stream/bot', 'Overview', 'Stream bot']]),
    section('live', 'Live', 'What you keep open while streaming.', [
        ['/studio/web/live', 'Activity and chat'], ['/studio/web/channel', 'Title, category and schedule', 'Channel and schedule'], ['/studio/web', 'OBS connection'],
        ['/studio/web/panels', 'Docks and pop-outs', 'OBS'], ['/studio/web/overlay-remote', 'Overlay remote', 'On screen'], ['/stream/bot/decks', 'Decks'],
    ]),
    section('chat', 'Chat bot', 'What the bot says and does in chat.', [
        ['/studio/web/commands', 'Commands', 'Stream bot Ready-made commands Your own commands'], ['/stream/bot/timers', 'Timers', 'Stream bot Timer groups'],
        ['/stream/bot/automations', 'Automations', 'Stream bot'], ['/stream/bot/runs', 'Automation history', 'Stream bot Run history'], ['/studio/web/ai-chat', 'AI replies'], ['/studio/web/relay', 'Chat relay'],
    ]),
    section('screen', 'On screen', 'What viewers see and hear.', [
        ['/studio/web/alerts', 'Alerts'], ['/studio/web/layout', 'Layout editor'], ['/stream/bot/overlays', 'Overlays and widgets', 'Stream bot'], ['/studio/web/labels', 'Stream labels'],
        ['/studio/web/clips', 'Clips'], ['/stream/bot/sounds', 'Sounds', 'Stream bot'], ['/studio/web/tts', 'Text to speech', 'Community'], ['/stream/bot/community/media', 'Media share', 'Community Media and speech'],
        ['/studio/web/media', 'GIFs and word votes'], ['/studio/web/effects', 'Effect board', 'Viewer effects'], ['/studio/web/widget-api', 'Widget API'],
    ]),
    section('viewers', 'Viewers', 'Points, games and ways to join in.', [
        ['/stream/bot/viewers', 'Viewers and points', 'Stream bot Community Loyalty and viewers'], ['/stream/bot/viewers/settings', 'Points and ranks'], ['/stream/bot/groups', 'Viewer groups'],
        ['/stream/bot/community', 'Community', 'Stream bot Overview'], ['/stream/bot/community/store', 'Points store', 'Community'], ['/stream/bot/community/games', 'Chat games', 'Community Raffles and games'],
        ['/stream/bot/community/more', 'More games', 'Community'], ['/studio/web/economy', 'Points games and economy', 'Community'], ['/studio/web/giveaways', 'Giveaways', 'Community (!join)'],
        ['/studio/web/rewards', 'Channel point rewards', 'Viewer effects'], ['/studio/web/votes', 'Game votes and polls', 'Viewer effects Game vote and YouTube polls'], ['/stream/bot/music', 'Song requests', 'Stream bot Community Music'],
        ['/stream/bot/community/quotes', 'Quotes', 'Community'], ['/studio/web/ext-board', 'Twitch extension leaderboard', 'Community'], ['/studio/web/tips', 'Tip links', 'Community'],
    ]),
    section('moderation', 'Moderation', 'One set of tools for your channels.', [
        ['/studio/web/moderation', 'Lockdown, sweep and queues'], ['/studio/web/mod-settings', 'Moderation settings'], ['/studio/web/filters', 'Chat filters', 'Chat bot'],
        ['/studio/web/chat-guard', 'Spoiler and backseat guard'], ['/studio/web/chat-history', 'Chat history and log'], ['/studio/web/tester', 'Message tester'],
    ]),
    section('restream', 'Restream', 'Send one stream to several places.', [['/stream', 'Destinations and stream key', 'Stream bot']]),
    section('stats', 'Stats', 'How your streams did.', [
        ['/studio/web/stats', 'Stream stats'], ['/studio/web/following', 'Followers and following', 'Stream bot'], ['/stream/bot/events', 'Event log', 'Stream bot Events'], ['/stream/bot/highlights', 'Highlights', 'Stream bot'],
    ]),
    section('pc', 'On your PC', 'What the Studio app does for you.', [
        ['/stream/bot/devices', 'Devices', 'Stream bot Settings'], ['/studio/web/game-bridge', 'Games and emulators', 'Viewer effects'], ['/stream/bot/voice', 'Your voice'], ['/studio/web/mcp', 'AI tools', 'Settings AI tools on my PC'],
    ]),
    section('settings', 'Settings', 'Accounts, and who else may help.', [
        ['/stream/bot/connections', 'Connections', 'Stream bot Connections and tips'], ['/stream/bot/import', 'Import from another bot', 'Stream bot'], ['/studio/web/editors', 'Editors and activity'], ['/studio/web/packs', 'Packs'], ['/studio/web/developer', 'Developer API'],
    ]),
]);

/** Where an editor changes channel, and switches back to their own. */
export const EDITORS_PAGE = '/studio/web/editors';

/** The menu with only these pages (what an editor of somebody else's channel was given) and the Editors page. */
export function channelMenuFor(pages) {
    const may = new Set([...(pages || []), EDITORS_PAGE]);
    return CHANNEL_MENU.map((s) => ({ ...s, pages: s.pages.filter((p) => may.has(p.href)) })).filter((s) => s.pages.length);
}

/** By invitation only (core/voice-clone/people.js): listed for the people it is for. */
const YOUR_VOICE = '/stream/bot/voice';
const WITHOUT_VOICE = Object.freeze(CHANNEL_MENU.map((s) => Object.freeze({ ...s, pages: Object.freeze(s.pages.filter((p) => p.href !== YOUR_VOICE)) })));
export const ownChannelMenu = ({ ownVoice = false } = {}) => (ownVoice === true ? CHANNEL_MENU : WITHOUT_VOICE);

const HREFS = CHANNEL_MENU.flatMap((s) => s.pages.map((p) => p.href));
/** /stream/bot is the overview, not the parent of every other page: an address that others start with is matched exactly. */
const EXACT = new Set(HREFS.filter((h) => HREFS.some((o) => o.startsWith(`${h}/`))));

const clean = (path) => String(path || '').split(/[?#]/)[0].replace(/\/+$/, '');

/** The listed page an address belongs to (/stream/bot/automations/12 is Automations), or null. */
export function channelPage(path) {
    const p = clean(path);
    if (HREFS.includes(p)) return p;
    return HREFS.filter((h) => !EXACT.has(h) && p.startsWith(`${h}/`)).sort((a, b) => b.length - a.length)[0] ?? null;
}

/** What an address is about: { kind, page } with kind 'home' | 'servers' | 'server' | 'channel' | 'app' | null. */
export function placeOf(path) {
    const p = clean(path);
    if (p === '/home') return { kind: 'home', page: null };
    if (p === '/dashboard' || p === '/servers' || p === '/manage') return { kind: 'servers', page: null };
    if (/^\/manage\/\d+/.test(p)) return { kind: 'server', page: null };
    if (p === '/stream' || p === '/stream/quick' || /^\/(stream\/bot|studio\/web)(\/|$)/.test(p)) return { kind: 'channel', page: channelPage(p) };
    if (/^\/studio(\/|$)/.test(p) || p === '/downloads/studio') return { kind: 'app', page: null };
    return { kind: null, page: null };
}

/*
 * ── ?page=<name> with a name we do not have ──
 * Old names, menu words and the obvious guesses (prefix, levels, tickets) go to their page, and the name of a place (safety,
 * members) to the overview, where that place begins; for the rest the page says so and offers the three nearest. Compared are the page's key, its title, the places it is listed in, its search words and its line of
 * description, in that order of trust.
 */
const STOP = new Set(['and', 'the', 'an', 'of', 'to', 'for', 'your', 'you', 'in', 'on', 'by', 'with', 'or', 'when', 'is', 'page', 'pages']);
/** Words people try that are written differently everywhere on the page they mean. */
const MEANT = Object.freeze({
    logs: 'logging', log: 'logging', rank: 'leveling', ranks: 'leveling', stats: 'serverstats', wizard: 'initialize', antiraid: 'advanced-protection', antinuke: 'security',
    autorole: 'utilities', autoroles: 'utilities', twitch: 'streamers', kick: 'streamers', youtube: 'feeds', bot: 'appearance', shop: 'economy', ban: 'moderation', bans: 'moderation', emoji: 'emoji-manager', emojis: 'emoji-manager',
    embed: 'custom-embeds', embeds: 'custom-embeds', support: 'tickets', home: 'overview', main: 'overview', start: 'overview', dashboard: 'overview', overview: 'overview',
});

/** Lower case, no accents or signs, a plural is its singular. */
function wordsOf(text) {
    const all = String(text ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f']/g, '').split(/[^a-z0-9]+/).filter(Boolean);
    const said = all.filter((w) => w.length > 1 && !STOP.has(w));
    return (said.length ? said : all).map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}
/** The same word, or one that goes on with a short ending: alias and aliases, level and leveling. */
const alike = (a, b) => a === b || (Math.min(a.length, b.length) >= 4 && Math.abs(a.length - b.length) <= 3 && (a.startsWith(b) || b.startsWith(a)));
const within = (asked, words) => asked.every((q) => words.some((w) => alike(q, w)));
/** How many letters may be wrong in a word of this length: a third, so that "qwertz" is not near "ticket". */
const slips = (word) => Math.min(3, Math.max(1, Math.floor(word.length / 3)));
/** How many letters have to change, for typing mistakes; two swapped ones are one mistake. Stops counting at `max`. */
function distance(a, b, max = 3) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let before = null, row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) {
            next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            if (before && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) next[j] = Math.min(next[j], before[j - 2] + 1);
        }
        if (Math.min(...next, ...(before ? row : [])) > max) return max + 1;
        before = row; row = next;
    }
    return row[b.length];
}

/**
 * @param {string} name                       what stands behind ?page=
 * @param {{ areas: object[], aliases?: object }} menu   manageAreas() and PAGE_ALIASES of core/manage-nav.js
 * @returns {{ page: string|null, anchor: string|null, near: { page, title, desc, place }[] }}  page: go there (anchor: to this part of the
 *   overview); near: when there is no page, the nearest first
 */
export function findServerPage(name, { areas = [], aliases = {} } = {}) {
    const items = areas.flatMap((a) => a.groups.flatMap((g) => g.items.map((it) => ({ it, place: a.label }))));
    const go = (page, anchor = null) => ({ page, anchor, near: [] });
    const has = (p) => p === 'overview' || items.some((x) => x.it.page === p);
    const plain = String(name ?? '').trim().toLowerCase().slice(0, 60);
    if (has(plain)) return go(plain);
    if (Object.hasOwn(aliases, plain)) return go(aliases[plain]);
    const meant = Object.hasOwn(MEANT, plain.replace(/[^a-z0-9]/g, '')) ? MEANT[plain.replace(/[^a-z0-9]/g, '')] : null;
    if (meant && has(meant)) return go(meant);
    const asked = wordsOf(plain);
    if (!asked.length) return go(null);
    const same = (words) => words.length === asked.length && within(asked, words);
    const joined = asked.join('');
    const scored = items.map((x, order) => {
        const key = wordsOf(x.it.page), title = wordsOf(x.it.title), tags = wordsOf(x.it.tags), about = wordsOf(x.it.desc);
        let score = 0;
        const give = (n) => { score = Math.max(score, n); };
        if (same(key) || key.join('') === joined) give(100);
        if (same(title) || title.join('') === joined) give(98);
        if (within(asked, title)) give(84 - 2 * title.length + (alike(asked[0], title[0]) ? 6 : 0));
        if (within(asked, key)) give(80 - 2 * key.length);
        if (within(asked, tags)) give(62 - Math.min(10, tags.findIndex((w) => alike(asked[0], w))));
        if (within(asked, about)) give(50);
        if (!score) {   // a typing mistake, or only some of the words
            const every = [...key, ...title, ...tags.slice(0, 12)];
            const off = asked.map((q) => Math.min(...every.map((w) => distance(q, w, slips(q)))));
            const near = asked.filter((q, i) => off[i] <= slips(q)).length;
            score = near ? (30 * near) / asked.length - off.reduce((n, o, i) => n + (o <= slips(asked[i]) ? o : 0), 0) * 4 - Math.abs(title.length - asked.length) : 0;
        }
        return { ...x, score, order };
    }).sort((a, b) => b.score - a.score || a.order - b.order);
    // The name of a place, whole or by its first word, says more than a word inside a page's title.
    const places = areas.flatMap((a) => [{ words: wordsOf(a.label), at: a.groups[0].key, lead: true }, ...a.groups.map((g) => ({ words: wordsOf(g.label), at: g.key }))]);
    const place = places.find((p) => same(p.words)) || (asked.length === 1 ? places.find((p) => p.lead && alike(asked[0], p.words[0])) : null);
    if (place && !(scored[0]?.score >= 98)) return go('overview', `cat-${place.at}`);
    if (scored[0]?.score >= 50) return go(scored[0].it.page);
    const part = places.find((p) => within(asked, p.words));
    if (part) return go('overview', `cat-${part.at}`);
    return { page: null, anchor: null, near: scored.filter((x) => x.score > 0).slice(0, 3).map((x) => ({ page: x.it.page, title: x.it.title, desc: x.it.desc, place: x.place })) };
}

/** false: a bot owner's own choice; true: everybody (see above). */
export const FOR_EVERYBODY = true;
/** The day everybody got them. For a week from then the line with the way back is on every page, afterwards on /home, until somebody closes it. */
export const EVERYBODY_SINCE = '2026-12-29';
const firstWeek = (now) => { const from = Date.parse(`${EVERYBODY_SINCE}T00:00:00Z`); return Number(now) < from + 7 * 86_400_000; };

/** The last day of the old layout is the day before this one (UTC). */
export const OLD_LAYOUT_ENDS = '2027-02-01';
export const oldLayoutOpen = (now = Date.now()) => Number(now) < Date.parse(`${OLD_LAYOUT_ENDS}T00:00:00Z`);
/** The date as the pages write it: 1 February 2027. */
export const oldLayoutEndsText = () => new Date(`${OLD_LAYOUT_ENDS}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/**
 * What the templates need to draw the menus of a signed-in person.
 *   prefs    their preferences (core/user-preferences.js)
 *   owner    is this one of the bot's owners (utils/constants.js isSuperAdmin)
 *   ownVoice may they open "Your voice" (core/voice-clone/people.js hasOwnVoice)
 *   editing  { ownerName, pages } while they work on somebody else's channel (core/stream-bot/activity/editors.js)
 * newLayout is what every template asks; without it (nobody signed in, or the old layout) they draw what they always did.
 * layoutSwitchUntil is the date to name next to the switch, and null once there is nothing to switch to; layoutNoteEverywhere puts the
 * line about it on every page (partials/site-header-places.ejs).
 */
export function layoutLocals(path, { prefs = null, owner = false, ownVoice = false, editing = null, now = Date.now(), everybody = FOR_EVERYBODY } = {}) {
    const open = oldLayoutOpen(now);
    const layoutSwitchUntil = open ? oldLayoutEndsText() : null;
    const isNew = everybody ? !(open && prefs?.oldLayout === true) : owner === true && prefs?.newLayout === true;
    if (!isNew) return everybody || owner === true ? { oldLayout: true, layoutSwitchUntil } : {};   // {}: nothing to choose yet
    return { newLayout: true, sitePlace: placeOf(path), channelMenu: editing ? channelMenuFor(editing.pages) : ownChannelMenu({ ownVoice }), channelEditing: editing || null, layoutSwitchUntil,
        layoutNoteEverywhere: open && everybody && firstWeek(now) && prefs?.menusNoteClosed !== true };
}

/** The preference to save for 'new' or 'old', or null when this person has no choice (yet, or any more). */
export function menusUpdate(choice, { owner = false, now = Date.now(), everybody = FOR_EVERYBODY } = {}) {
    if (choice !== 'new' && choice !== 'old') return null;
    if (!everybody) return owner === true ? { newLayout: choice === 'new' } : null;
    return oldLayoutOpen(now) || choice === 'new' ? { oldLayout: choice === 'old' } : null;
}

export default { CHANNEL_MENU, EDITORS_PAGE, OLD_LAYOUT_ENDS, channelMenuFor, ownChannelMenu, channelPage, placeOf, findServerPage, FOR_EVERYBODY, EVERYBODY_SINCE, oldLayoutOpen, oldLayoutEndsText, layoutLocals, menusUpdate };
