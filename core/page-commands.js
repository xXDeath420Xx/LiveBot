/**
 * "From Discord" on a manage page: the commands that do the same job as the page, so an admin who prefers
 * Discord (or a member asking "is there a command for this?") sees them next to the settings.
 *
 * PAGE_COMMANDS maps a page key (core/manage-nav.js ?page=<key>) to command path prefixes: "music" covers
 * every /music path, "engage birthday" the birthday group, and "-link-filter threats" leaves out what belongs to another page.
 * A name that looks right is not enough: "utilities" would list bug reports on a page about roles and voice channels.
 * What to type comes from the live command catalog
 * (core/command-catalog.js), so a command moved between slash and text, or mounted under another parent, shows
 * its current form without touching this file. tests/page-commands-live.test.js checks every prefix still
 * matches a real command.
 *
 * Per-server commands (cannabis, the guildScoped ones) are never listed: most servers do not have them.
 * Pages that already explain their own commands (OWN_SECTION) get no box.
 */
import { PAGE_ALIASES } from './manage-nav.js';
import { menuPathFor } from './guild-shortcuts.js';

export const PAGE_COMMANDS = Object.freeze({
    initialize: ['setup', 'orientation'],
    takeover: ['takeover'],
    core: ['timezone', 'settings'],
    commands: ['help', 'run'],
    'emoji-manager': ['emoji'],
    backups: ['admin backup'],
    'discord-native': ['native-poll', 'schedule discord'],
    'protection-settings': ['protection managers', 'protection allowlist'],
    security: ['protection joingate', 'protection antinuke'],
    'advanced-protection': ['protection raid', 'selfbot', 'lockdown'],
    'global-ban': ['globalban', 'protection globalban'],
    'name-filters': ['namefilter'],
    'avatar-protection': ['avatarfilter', '-avatarfilter nsfw'],
    'nsfw-protection': ['avatarfilter nsfw'],
    'message-threats': ['link-filter threats'],
    'link-filter': ['link-filter', '-link-filter threats'],
    moderation: ['warn', 'timeout', 'kick', 'history', 'admin mod', 'modreason', 'erase', 'member-flag'],
    automod: ['protection spam pattern-add', 'protection spam pattern-list', 'protection spam pattern-toggle', 'protection spam pattern-remove', 'protection spam pattern-false-positive'],
    'commission-filter': ['commission-filter'],
    verification: ['systems verification', 'admin verification'],
    welcome: ['manage welcome', '-manage welcome set-autorole'],
    'reaction-roles': ['manage roles'],
    'bulk-roles': ['admin roles'],
    'role-manager': ['server role', 'warn', 'timeout', 'kick', 'history'],
    'channel-access': ['channel-access', 'systems temp-access'],
    leveling: ['level', 'rankcard'],
    achievements: ['engage achievement'],
    starboard: ['community starboard'],
    birthday: ['engage birthday'],
    giveaways: ['manage giveaway'],
    polls: ['manage poll', 'native-poll'],
    suggestions: ['engage suggest'],
    'word-alerts': ['words'],
    games: ['arcade trivia', 'arcade hangman'],
    counting: ['arcade counting'],
    minigames: ['cat', 'tree'],
    boardgames: ['arcade fourinarow', 'arcade tictactoe', 'arcade memory', 'arcade gofish'],
    wordgames: ['wordgame'],
    emojihunt: ['arcade emojihunt'],
    communitygoals: ['arcade goals'],
    tournaments: ['tournament'],
    fishing: ['fish'],
    pokemon: ['pokemon'],
    cah: ['cah'],
    digimon: ['digimon'],
    owo: ['owo', 'owo2', 'owo-profile', 'autohunt'],
    rpg: ['rpg'],
    greenhouse: ['arcade greenhouse'],
    economy: ['economy', '-economy gamble', '-economy trade'],
    gambling: ['economy gamble'],
    trading: ['economy trade', 'engage trade', 'engage report scammer', 'engage report vendor', 'engage report review', 'engage report check'],
    'free-games': ['alerts freegames'],
    'game-news': ['alerts gamenews'],
    'steam-library': ['steam'],
    destiny: ['destiny'],
    streamers: ['socials streamer', 'stream', 'livecheck', 'utilities cleanup'],
    'twitch-schedules': ['integrations twitch'],
    teams: ['admin teamsync'],
    announcements: ['systems live-style'],
    'stream-ended': ['systems stream-ended'],
    'auto-track': ['systems autotrack'],
    'twitch-clips': ['alerts clips'],
    tiktok: ['socials tiktok'],
    'event-schedule': ['engage events'],
    'self-promo': ['systems selfpromo'],
    feeds: ['socials feed', 'socials twitter'],
    'community-support': ['systems community'],
    throne: ['throne'],
    fourthwall: ['fourthwall'],
    kofi: ['kofi'],
    music: ['music'],
    soundboard: ['soundboard', 'soundboard-play', 'admin vcsounds'],
    'custom-commands': ['cc', 'manage commands'],
    tags: ['engage tags'],
    announce: ['announce'],
    'custom-embeds': ['admin embed'],
    schedule: ['schedule', '-schedule signup', '-schedule discord'],
    'scheduled-messages': ['alerts scheduled'],
    reminders: ['notes remind'],
    timecapsules: ['notes timecapsule'],
    holidays: ['holiday'],
    weather: ['weather check'],
    sticky: ['notes sticky'],
    utilities: ['manage welcome set-autorole', 'admin temp-channel', 'alerts autopublish'],
    logging: ['logs-setup'],
    'activity-audit': ['activity'],
    serverstats: ['server stats', 'stats'],
    emojistats: ['user emojistats'],
    tickets: ['support ticket', 'support panel', 'ai-reply'],
    forms: ['support forms'],
    todo: ['todo'],
    // Generated feature pages (core/feature-config-spec.js).
    'voice-reader': ['setnick', 'voice reader'],
    'voice-transcription': ['voice transcribe', 'voice privacy'],
    translation: ['tools translate'],
    qotd: ['qotd'],
    'event-reminders': ['schedule signup', 'schedule discord'],
    loyalty: ['loyalty'],
});

/** Pages whose own partial already has a "From Discord" section. */
export const OWN_SECTION = Object.freeze(new Set(['voice-stay']));

export const DEFAULT_LIMIT = 6;

const matches = (path, prefix) => path === prefix || path.startsWith(`${prefix} `);

/**
 * The commands to show on `page`, from a catalog (getCatalog(client)).
 * @returns {{ items: { form: string, kind: 'slash'|'game'|'text', typed?: string, description: string }[], more: number } | null}
 *   kind 'slash' is picked from the / menu, 'text' is typed as a message, 'game' is picked from the menu where the server
 *   has the game on (core/guild-shortcuts.js) and can be typed everywhere (`typed`, where that is not the same name).
 *   null when the page has none.
 */
export function commandsForPage(page, catalog, { limit = DEFAULT_LIMIT } = {}) {
    const key = PAGE_ALIASES[String(page || '')] || String(page || '');
    if (OWN_SECTION.has(key)) return null;
    const prefixes = PAGE_COMMANDS[key];
    if (!prefixes?.length || !catalog?.commands?.length) return null;
    const notHere = prefixes.filter((p) => p.startsWith('-')).map((p) => p.slice(1));
    const seen = new Set();
    const all = [];
    for (const prefix of prefixes.filter((p) => !p.startsWith('-'))) {
        for (const c of catalog.commands) {
            if (c.serverOnly || c.personal || c.menu) continue;
            for (const p of c.paths || []) {
                if (!matches(p.path, prefix) || seen.has(p.path) || notHere.some((other) => matches(p.path, other))) continue;
                const menu = p.slash ? null : menuPathFor(p.path);
                const form = p.slash ? `/${p.slash}` : menu ? `/${menu}` : (p.text || null);
                if (!form) continue;
                seen.add(p.path);
                all.push({ form, kind: p.slash ? 'slash' : menu ? 'game' : 'text', ...(menu && p.text !== form ? { typed: p.text } : {}), description: String(p.description || '').trim() });
            }
        }
    }
    if (!all.length) return null;
    return { items: all.slice(0, limit), more: Math.max(0, all.length - limit) };
}

export default { PAGE_COMMANDS, OWN_SECTION, commandsForPage };
