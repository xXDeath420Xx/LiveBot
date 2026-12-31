/*
 * Which dashboard pages each guide explains. One list, used in three places:
 *   - a guide has a button per page (/open/<page>, dashboard/routes/open-page.js) and links the page names in its text;
 *   - a dashboard page links its guides next to "What this does" (views/partials/kit/_help.ejs);
 *   - tests/guide-pages.test.js fails when a guide names a page in bold that is not listed here.
 *
 * pages  what the guide explains, the main page first. A page may be in several guides: the guide that has it earliest in
 *        its list is the page's main guide.
 * also   pages the guide only points to. Their names are linked in its text; the page itself does not link back.
 *
 * Names are the ?page= keys of core/manage-nav.js. The pages about your channels (Studio Web and the stream bot) have a list
 * of their own, CHANNEL_PAGES: the guide has a button per page, and the page links the guide under its heading
 * (views/partials/channel-guides.ejs). A guide about something else (Kick Defender, your account, your data) has no entry.
 */
import { buildManageNav, manageAreas, PAGE_ALIASES } from '../../../core/manage-nav.js';
import { FEATURE_SPECS } from '../../../core/feature-config-spec.js';
import { CHANNEL_MENU, channelPage } from '../../../core/site-places.js';

const MAP = {
    'getting-started': { pages: ['initialize'], also: ['protection-settings'] },
    'server-tune-up': { pages: ['tune-up', 'weekly-recap'], also: ['core', 'backups'] },
    commands: { pages: ['commands', 'command-center', 'core', 'language', 'permissions', 'context-menus'] },
    moderation: { pages: ['moderation', 'automod', 'logging', 'action-log'], also: ['role-manager'] },
    'spam-limits': { pages: ['automod-spam', 'automod-heat', 'invite-policy', 'channel-post-rules'], also: ['moderation', 'advanced-protection'] },
    'ai-moderation': { pages: ['ai-moderation', 'mod-accuracy'], also: ['phishing', 'message-threats'] },
    'raid-protection': { pages: ['advanced-protection'], also: ['security', 'mass'] },
    'anti-nuke-join-gate': { pages: ['security', 'protection-settings', 'rejoin', 'alt-detection'], also: ['verification', 'network-intel'] },
    'scam-links': { pages: ['phishing', 'link-filter', 'message-threats', 'domain-reports'], also: ['protection-settings'] },
    'spam-filters': { pages: ['commission-filter', 'advanced-protection', 'network-intel'], also: ['protection-settings', 'trading'] },
    'global-ban': { pages: ['global-ban'], also: ['protection-settings'] },
    verification: { pages: ['verification'], also: ['initialize', 'protection-settings', 'security'] },
    'quarantine-name-avatar': { pages: ['name-filters', 'avatar-protection', 'quarantine'], also: ['protection-settings'] },
    'nsfw-protection': { pages: ['nsfw-protection'], also: ['avatar-protection', 'message-threats', 'protection-settings'] },
    'support-tickets': { pages: ['tickets'], also: ['logging'] },
    modmail: { pages: ['modmail', 'staff-contact'] },
    forms: { pages: ['forms', 'join-requests'] },
    'go-live-alerts': { pages: ['streamers', 'stream-signup', 'streamer-blocklist'], also: ['stream-ended', 'announcements', 'tiktok', 'self-promo', 'auto-track'] },
    'stream-alert-options': { pages: ['announcements', 'stream-ended', 'tiktok'] },
    'twitch-tools': { pages: ['role-sync', 'auto-track', 'teams', 'twitch-clips', 'community-support'], also: ['role-manager'] },
    'twitch-analytics': { pages: ['role-sync', 'streamers'], also: ['action-log'] },
    'social-feeds': { pages: ['feeds'] },
    schedules: { pages: ['schedule', 'twitch-schedules', 'schedule-calendar'], also: ['event-reminders'] },
    'self-promo': { pages: ['self-promo'], also: ['stream-signup', 'advanced-protection', 'auto-purge'] },
    'supporter-alerts': { pages: ['kofi', 'throne', 'fourthwall'] },
    welcome: { pages: ['welcome'] },
    orientation: { pages: ['orientation'], also: ['theme'] },
    'reaction-roles': { pages: ['reaction-roles'] },
    levels: { pages: ['leveling', 'rankcard', 'loyalty'], also: ['core'] },
    'roles-tools': { pages: ['role-manager', 'bulk-roles', 'stat-roles', 'sticky-roles', 'channel-access', 'colorroles'], also: ['utilities'] },
    community: { pages: ['starboard', 'suggestions', 'birthday'], also: ['channel-post-rules'] },
    achievements: { pages: ['achievements'] },
    'giveaways-polls': { pages: ['giveaways', 'polls', 'tournaments', 'communitygoals'] },
    'confessions-qotd': { pages: ['confessions', 'qotd'], also: ['core'] },
    music: { pages: ['music', 'ai-dj'] },
    'watch-together': { pages: ['cinema'] },
    'voice-channels': { pages: ['utilities'], also: ['commands'] },
    'ai-assistant': { pages: ['ai-assistant', 'imagine', 'tts', 'voice-reader', 'voice-transcription'] },
    translation: { pages: ['translation'] },
    economy: { pages: ['economy', 'gambling'] },
    'chat-games': { pages: ['counting', 'wordgames', 'games', 'arcade', 'emojihunt'], also: ['music', 'economy'] },
    'collecting-games': { pages: ['minigames', 'fishing', 'pokemon', 'digimon'] },
    critters: { pages: ['owo'], also: ['logging'] },
    greenhouse: { pages: ['greenhouse'] },
    'custom-bot': { pages: ['appearance', 'theme', 'webhooks'] },
    'clear-channels': { pages: ['auto-purge', 'smart-purge'], also: ['core'] },
    announcements: { pages: ['announce', 'custom-embeds', 'scheduled-messages', 'sticky', 'utilities'] },
    'game-news': { pages: ['game-news', 'free-games', 'steam-library', 'steam-watch', 'destiny'] },
    'server-stats': { pages: ['serverstats', 'analytics', 'stat-displays', 'emojistats', 'activity-audit', 'insights'], also: ['core', 'weekly-recap', 'stat-roles'] },
    'custom-commands': { pages: ['custom-commands', 'autoresponders', 'tags'], also: ['command-center'] },
    'discord-events': { pages: ['event-reminders', 'discord-native', 'soundboard'] },
    backups: { pages: ['backups', 'csv'], also: ['takeover'] },
    'replace-bots': { pages: ['takeover'], also: ['backups', 'leveling'] },
    'task-lists': { pages: ['todo'] },
    'reminders-utilities': { pages: ['reminders', 'timecapsules', 'holidays'] },
    'weather-timezones': { pages: ['weather', 'utilities'] },
    'your-tools': { pages: ['word-alerts'] },
};

export const GUIDE_PAGES = Object.freeze(Object.fromEntries(Object.entries(MAP).map(([slug, v]) => [slug, Object.freeze({ pages: Object.freeze(v.pages), also: Object.freeze(v.also || []) })])));

/** Guide -> addresses from core/site-places.js, the main page first. */
export const CHANNEL_PAGES = Object.freeze({
    'stream-bot': ['/stream/bot', '/stream/bot/connections', '/stream/bot/automations', '/stream/bot/runs', '/stream/bot/timers', '/stream/bot/overlays', '/stream/bot/sounds', '/stream/bot/music', '/stream/bot/devices'],
    'switch-chat-bots': ['/stream/bot/import', '/studio/web/commands'],
    'stream-moderation': ['/studio/web/filters', '/studio/web/moderation', '/studio/web/mod-settings', '/studio/web/chat-guard', '/studio/web/chat-history', '/studio/web/tester'],
    'stream-rewards-effects': ['/studio/web/rewards', '/studio/web/effects'],
    'stream-text-to-speech': ['/studio/web/tts', '/stream/bot/community/media'],
    'stream-points': ['/stream/bot/viewers/settings', '/stream/bot/viewers', '/stream/bot/community/games', '/stream/bot/community/more', '/studio/web/economy', '/stream/bot/community/store', '/stream/bot/community'],
    'stream-editors': ['/studio/web/editors'],
    restream: ['/stream'],
    studio: ['/stream/bot/devices'],
});
const CHANNEL_LABEL = new Map(CHANNEL_MENU.flatMap((s) => s.pages).map((p) => [p.href, p.label]));

/** The channel pages a guide explains, for its buttons: [{ href, label }]. */
export function channelPagesOf(slug) {
    return (Object.hasOwn(CHANNEL_PAGES, slug) ? CHANNEL_PAGES[slug] : []).filter((h) => CHANNEL_LABEL.has(h)).map((href) => ({ href, label: CHANNEL_LABEL.get(href) }));
}

let items = null;
/** A dashboard page by its key (aliases resolved): { page, title, desc, area }, area being where the menu has it (manageAreas). */
export function dashboardPage(key) {
    if (!items) {
        items = new Map();
        for (const a of manageAreas(buildManageNav(FEATURE_SPECS))) for (const it of a.groups.flatMap((g) => g.items)) items.set(it.page, { page: it.page, title: it.title, desc: it.desc, area: a.label });
    }
    const k = String(key || '');
    return items.get(Object.hasOwn(PAGE_ALIASES, k) ? PAGE_ALIASES[k] : k) || null;
}

/** The pages a guide explains, for its buttons. */
export function pagesOf(slug) {
    return (GUIDE_PAGES[slug]?.pages || []).map(dashboardPage).filter(Boolean);
}

/** Page title (lower case) -> page key, for every page a guide explains or points to: the names inline() links. */
export function pageNamesOf(slug) {
    const e = GUIDE_PAGES[slug];
    return new Map((e ? [...e.pages, ...e.also] : []).map(dashboardPage).filter(Boolean).map((p) => [p.title.toLowerCase(), p.page]));
}

const mainFirst = (lists, key) => lists.map(([slug, pages]) => [slug, pages.indexOf(key)]).filter(([, at]) => at >= 0).sort((a, b) => a[1] - b[1]).map(([slug]) => slug);

/** Slugs of the guides that explain a page, its main guide first. */
export function guideSlugsFor(page) {
    const key = dashboardPage(page)?.page;
    return key ? mainFirst(Object.entries(GUIDE_PAGES).map(([slug, e]) => [slug, e.pages]), key) : [];
}

/** The same for an address about your channels; a page under a listed one (/stream/bot/automations/12) counts as that one. */
export function guideSlugsForPath(path) {
    const key = channelPage(path);
    return key ? mainFirst(Object.entries(CHANNEL_PAGES), key) : [];
}
