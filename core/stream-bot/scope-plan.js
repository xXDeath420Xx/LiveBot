/*
 * The 2026-11-23 scope plan: the OAuth scopes CertiFried added for the competitor gap list, which sign-in asks for each one,
 * what each turns on in plain words, and the "CertiFried needs updated permissions" banner. Pure; no DB, no network.
 *
 * Owner rulings (2026-11-23): the old ban on user:read:follows is lifted ("add the new scopes we'd need for all features from
 * all sites"); re-signing in is fine, so every connect asks for the full set and an older grant is told, once per page, what
 * reconnecting adds. Twitch private GQL stays forbidden. YouTube/Google scopes do NOT change while Google verifies the app
 * (core/stream-bot/youtube/config.js ALLOWED_GOOGLE_SCOPES); the wanted ones are listed in the report only.
 *
 *   TWITCH_ADDED.streamBot | .analytics | .write   scopes added to each Twitch sign-in on 2026-11-23
 *   KICK_ADDED                                     scopes added to the Kick channel bot sign-in (asked for only when the
 *                                                  owner has ticked them on the Kick app: kickAddedEnabled(env))
 *   PLAN_LABELS[scope]                             what the scope turns on, in plain words
 *   missingFrom(granted, wanted)                   wanted scopes a stored grant lacks ([] when the grant is unknown)
 *   reconnectPrompt(platform, feature, scope, granted)   'Reconnect Twitch to enable <feature>.' or null when granted
 *   permissionsBanner({ twitch, kick, server })    { show, title, text, items: [{ platform, label, href, enables[] }] }
 *   serverItems(rows, guildId)                     the main dashboard's per-server items: the analytics and write grants of
 *                                                  that Discord server (twitch_role_sync_config rows) that lack 2026-11-23 scopes
 *
 * Tested in tests/scope-plan.test.js.
 */
import { scopeSatisfied } from './scopes.js';

export const PLAN_DATE = '2026-11-23';

export const TWITCH_ADDED = Object.freeze({
    // The Stream bot grant (core/stream-bot/scopes.js STREAM_BOT_SCOPES, /auth/twitch/streambot).
    streamBot: Object.freeze([
        'user:read:follows',                  // Following list and follow-back check (gaps #73, #74)
        'moderator:manage:unban_requests',    // Unban requests in Studio (#35); also completes channel.moderate v2
        'moderator:read:moderators',          // channel.moderate v2: every moderator action (#19 moderation history, #6 revert log)
        'moderator:read:vips',                // channel.moderate v2 (same)
        'moderator:manage:automod_settings',  // Lockdown raises the AutoMod level and restores it (#5)
        'moderator:manage:suspicious_users',  // Marking or clearing suspicious users (#5, #48): nothing does it yet
        'channel:read:editors',               // Suggest your Twitch editors as Studio Web editors (#54)
    ]),
    // The server analytics grant (dashboard/routes/auth-twitch-broadcaster.js, twitch_role_sync_config.token_scopes): with the
    // read scopes it already holds these complete what channel.moderate v2 needs (Moderator activity on Twitch Analytics).
    analytics: Object.freeze([
        'moderator:read:moderators',
        'moderator:read:vips',
        'moderator:read:banned_users',
        'moderator:read:chat_messages',
        'moderator:read:chat_settings',
    ]),
    // The server write grant (dashboard/routes/auth-twitch-write.js, tier_b_scopes).
    write: Object.freeze([
        'moderator:manage:automod_settings',
        'moderator:manage:suspicious_users',
    ]),
});

/** Added to the Kick channel bot sign-in (core/stream-bot/kick-scopes.js). */
export const KICK_ADDED = Object.freeze(['kicks:read']);

/**
 * Kick refuses a sign-in that asks for a scope its developer app has not enabled (owner action on kick.com/settings/developer),
 * so KICK_ADDED is asked for only once the owner sets KICK_SCOPES_2026_11=1 after ticking them there.
 */
export const kickAddedEnabled = (env = process.env) => String(env?.KICK_SCOPES_2026_11 || '') === '1';

export const PLAN_LABELS = Object.freeze({
    'user:read:follows': 'Following list and follow-back check',
    'moderator:manage:unban_requests': 'Unban requests in Studio Web',
    'moderator:read:moderators': 'Full moderation history from Twitch',
    'moderator:read:vips': 'Full moderation history from Twitch',
    'moderator:read:banned_users': 'Full moderation history from Twitch',
    'moderator:read:chat_messages': 'Full moderation history from Twitch',
    'moderator:read:chat_settings': 'Full moderation history from Twitch',
    'moderator:manage:automod_settings': 'AutoMod level changes (Lockdown)',
    'moderator:manage:suspicious_users': 'Mark or clear suspicious users (nothing uses it yet)',
    'channel:read:editors': 'Suggest your Twitch editors as Studio Web editors',
    'kicks:read': 'KICKs gifts and leaderboards',
});

/** The short "words" form for messages: "so CertiFried can <words>". */
export const PLAN_WORDS = Object.freeze({
    'user:read:follows': 'read the channels you follow',
    'moderator:manage:unban_requests': 'approve and deny unban requests',
    'moderator:read:moderators': 'read every moderator action',
    'moderator:read:vips': 'read every moderator action',
    'moderator:manage:automod_settings': 'change your AutoMod level',
    'moderator:manage:suspicious_users': 'mark or clear suspicious users',
    'channel:read:editors': 'read your Twitch editors',
});

const PLATFORM_LABEL = Object.freeze({ twitch: 'Twitch', kick: 'Kick' });
const RECONNECT = Object.freeze({
    twitch: '/auth/twitch/streambot',
    kick: '/tokes-bot/auth/kick?returnTo=/stream/bot/connections',
});

const scopeList = (s) => (Array.isArray(s) ? s : s instanceof Set ? [...s] : String(s ?? '').split(/[\s,]+/)).map(String).filter(Boolean);

/**
 * Wanted scopes the grant lacks. A manage scope satisfies its read scope (scopes.js scopeSatisfied). `granted` null or empty
 * means "unknown" (no grant, or the platform did not say), and then nothing is reported missing.
 */
export function missingFrom(granted, wanted) {
    const have = new Set(scopeList(granted));
    if (!have.size) return [];
    return scopeList(wanted).filter((s) => !scopeSatisfied(have, s));
}

/** Unique labels, in order; a scope with no label in `extra` or PLAN_LABELS is left to the caller's extraLabels. */
const labelsOf = (scopes, extra = {}) => [...new Set(scopes.map((s) => extra[s] || PLAN_LABELS[s]).filter(Boolean))];

/** The per-feature prompt: null when the grant has the scope (or is unknown), else plain words with the platform name. */
export function reconnectPrompt(platform, feature, scope, granted) {
    if (!missingFrom(granted, [scope]).length) return null;
    return `Reconnect ${PLATFORM_LABEL[platform] || platform} to enable ${feature || PLAN_LABELS[scope] || scope}.`;
}

/**
 * The banner for the signed-in streamer.
 * @param {object} p
 * @param {{ scopes: string[]|string, wanted: string[], extraLabels?: string[], labels?: object }|null} [p.twitch]  the Stream bot
 *        grant (active only). extraLabels: what scopes.js REAPPROVE says the grant lacks; labels: scope → words
 * @param {{ scopes: string[]|string, wanted: string[], labels?: object }|null} [p.kick]   the Kick channel bot sign-in
 * @returns {{ show: boolean, title: string, text: string, items: Array<{ platform, label, href, enables: string[] }> }}
 */
export function permissionsBanner({ twitch = null, kick = null, server = [] } = {}) {
    const items = [];
    for (const [platform, g] of [['twitch', twitch], ['kick', kick]]) {
        if (!g) continue;
        const missing = missingFrom(g.scopes, g.wanted);
        let enables = [...new Set([...labelsOf(missing, g.labels || {}), ...(g.extraLabels || [])])];
        if (!missing.length && !(g.extraLabels || []).length) continue;
        if (!enables.length) enables = ['New features'];
        items.push({ platform, label: `Reconnect ${PLATFORM_LABEL[platform]}`, href: RECONNECT[platform], enables: enables.slice(0, 8), more: Math.max(0, enables.length - 8) });
    }
    items.push(...(server || []));
    const names = [...new Set(items.map((i) => PLATFORM_LABEL[i.platform]))].join(' and ');
    return {
        show: items.length > 0,
        title: 'CertiFried needs updated permissions for new features',
        text: items.length ? `Reconnect ${names} to turn them on. Everything you use today keeps working until then.` : '',
        items,
    };
}

/**
 * The main dashboard's per-server items for one Discord server.
 * @param {Array<{ token_scopes, tier_b_scopes, has_tier_b, broadcaster_token_status, tier_b_token_status, broadcaster_twitch_username }>} rows
 * @param {string} guildId  a Discord snowflake (the caller has checked the user manages it)
 * A grant that already needs a reconnect (status needs_reauth) is left out: the Twitch Analytics page already says so.
 */
export function serverItems(rows, guildId) {
    if (!/^\d{17,20}$/.test(String(guildId || ''))) return [];
    const items = [];
    const seen = new Set();
    for (const r of rows || []) {
        const who = r.broadcaster_twitch_username ? ` (${String(r.broadcaster_twitch_username).slice(0, 40)})` : '';
        const read = r.broadcaster_token_status === 'needs_reauth' ? [] : missingFrom(r.token_scopes, TWITCH_ADDED.analytics);
        if (read.length && !seen.has('an')) {
            seen.add('an');
            items.push({ platform: 'twitch', label: `Reconnect Twitch analytics${who}`, href: `/auth/twitch/broadcaster/${guildId}`, enables: labelsOf(read), more: 0 });
        }
        const write = !Number(r.has_tier_b) || r.tier_b_token_status === 'needs_reauth' ? [] : missingFrom(r.tier_b_scopes, TWITCH_ADDED.write);
        if (write.length && !seen.has('wr')) {
            seen.add('wr');
            items.push({ platform: 'twitch', label: `Reconnect Twitch write access${who}`, href: `/auth/twitch/broadcaster-write/${guildId}`, enables: labelsOf(write), more: 0 });
        }
    }
    return items;
}

/*
 * YouTube: no scope is added or named in code while Google verifies the app (tests/youtube*.test.js forbid any Google scope
 * outside youtube/config.js). The scopes wanted after approval are listed in scope-plan-report.md and the gap analysis only.
 */

export default {
    PLAN_DATE, TWITCH_ADDED, KICK_ADDED, kickAddedEnabled, PLAN_LABELS, PLAN_WORDS, missingFrom, reconnectPrompt, permissionsBanner,
    serverItems,
};
