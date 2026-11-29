/*
 * Chat relay settings (Wave H, gap #25): the `relay` key of the stream bot profile settings. Pure, no I/O.
 *
 *   relay = {
 *     enabled         false                    the master switch
 *     routes          { 'twitch>kick': false, … }   which source chat goes to which target (Discord as a target and a source)
 *     discord         { guildId, channelId }   the one Discord channel (a server the streamer manages where CertiFried is)
 *     skipCommands    true                     lines that start with a command prefix are not passed on
 *     links           'strip' | 'skip' | 'keep'   a line with a link: the link removed (default), the line dropped, or kept
 *     maxLength       300 (20..450)            longer lines are cut
 *     onlyRoles       []                       when set, only moderators / VIPs / subscribers (and the broadcaster) are passed on
 *     blocklist       []                       words or phrases; a line containing one is not passed on (up to 100)
 *     skipBots        true                     known bot accounts (Nightbot, StreamElements, Moobot …) are not passed on
 *     holdSeconds     2 (0..10)                wait this long so a line a moderator or filter removes is not passed on
 *     showPlatform    true                     "[Kick] name: text" (off: "name: text")
 *     youtube         { send: false, dailyCap: 30 (1..100) }   sending into YouTube chat uses YouTube API quota, so it needs
 *                                              its own confirmation and a hard daily cap (UTC day)
 *   }
 * Tested in tests/wave-h-relay.test.js.
 */
export const RELAY_PLATFORMS = Object.freeze(['twitch', 'kick', 'youtube', 'discord']);
export const PLATFORM_NAMES = Object.freeze({ twitch: 'Twitch', kick: 'Kick', youtube: 'YouTube', discord: 'Discord' });
export const ROUTES = Object.freeze(RELAY_PLATFORMS.flatMap((a) => RELAY_PLATFORMS.filter((b) => b !== a).map((b) => `${a}>${b}`)));
export const ROLE_CHOICES = Object.freeze(['moderator', 'vip', 'subscriber']);
export const LINK_MODES = Object.freeze(['strip', 'skip', 'keep']);
export const LIMITS = Object.freeze({ maxLength: [20, 450], holdSeconds: [0, 10], dailyCap: [1, 100], blocklist: 100, blockWord: 60 });
export const KNOWN_BOTS = Object.freeze(['nightbot', 'streamelements', 'streamlabs', 'moobot', 'fossabot', 'wizebot', 'soundalerts', 'sery_bot', 'botrixoficial', 'kickbot', 'streamerbot', 'certifriedbot']);
export const YOUTUBE_NOTE = 'Sending a line into YouTube chat uses your YouTube API quota (about 20 units a line out of 10,000 a day), so it stays off until you confirm it, and stops at the daily cap.';

export function defaultRelay() {
    return {
        enabled: false, routes: Object.fromEntries(ROUTES.map((r) => [r, false])), discord: { guildId: null, channelId: null },
        skipCommands: true, links: 'strip', maxLength: 300, onlyRoles: [], blocklist: [], skipBots: true, holdSeconds: 2, showPlatform: true,
        youtube: { send: false, dailyCap: 30 },
    };
}

const clamp = (v, [lo, hi], d) => { const n = Math.round(Number(v)); return v === '' || v == null || !Number.isFinite(n) ? d : Math.min(hi, Math.max(lo, n)); };
const snowflake = (v) => (/^\d{17,20}$/.test(String(v ?? '')) ? String(v) : null);

/** A stored or saved value → a full, safe settings object (missing or bad fields take the default). */
export function relayOf(raw) {
    const d = defaultRelay();
    const r = raw && typeof raw === 'object' ? raw : {};
    const routes = { ...d.routes };
    if (r.routes && typeof r.routes === 'object') for (const k of ROUTES) routes[k] = r.routes[k] === true;
    const blocklist = Array.isArray(r.blocklist) ? r.blocklist : typeof r.blocklist === 'string' ? r.blocklist.split(/[\n,]/) : [];
    return {
        enabled: r.enabled === true,
        routes,
        discord: { guildId: snowflake(r.discord?.guildId), channelId: snowflake(r.discord?.channelId) },
        skipCommands: r.skipCommands !== false,
        links: LINK_MODES.includes(r.links) ? r.links : d.links,
        maxLength: clamp(r.maxLength, LIMITS.maxLength, d.maxLength),
        onlyRoles: Array.isArray(r.onlyRoles) ? ROLE_CHOICES.filter((x) => r.onlyRoles.includes(x)) : [],
        blocklist: [...new Set(blocklist.map((w) => String(w).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().toLowerCase().slice(0, LIMITS.blockWord)).filter(Boolean))].slice(0, LIMITS.blocklist),
        skipBots: r.skipBots !== false,
        holdSeconds: clamp(r.holdSeconds, LIMITS.holdSeconds, d.holdSeconds),
        showPlatform: r.showPlatform !== false,
        youtube: { send: r.youtube?.send === true, dailyCap: clamp(r.youtube?.dailyCap, LIMITS.dailyCap, d.youtube.dailyCap) },
    };
}

/** A save from the page: { ok, value, errors[] }. YouTube as a target needs youtube.send (the confirmation). */
export function cleanRelay(input) {
    const errors = [];
    const v = relayOf(input);
    const ytTarget = Object.entries(v.routes).some(([k, on]) => on && k.endsWith('>youtube'));
    if (ytTarget && !v.youtube.send) errors.push('To pass lines into YouTube chat, tick "I understand this uses my YouTube quota" first.');
    const dcRoute = Object.entries(v.routes).some(([k, on]) => on && k.includes('discord'));
    if (dcRoute && (!v.discord.guildId || !v.discord.channelId)) errors.push('Pick the Discord server and channel for the Discord routes.');
    return { ok: !errors.length, value: v, errors };
}

/** The routes that start at a source platform and are switched on. */
export function targetsFor(settings, source) {
    if (!settings?.enabled) return [];
    return RELAY_PLATFORMS.filter((t) => t !== source && settings.routes[`${source}>${t}`] === true && (t !== 'youtube' || settings.youtube.send === true));
}

export default { defaultRelay, relayOf, cleanRelay, targetsFor, ROUTES, RELAY_PLATFORMS, YOUTUBE_NOTE };
