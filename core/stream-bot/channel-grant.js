/*
 * Stream bot: can the streamer's own Twitch grant do one thing on one channel? (Studio Web gaps part 3, 2026-11-22.)
 *
 *   grantFor({ store, broadcasterId, scope })  → { ok, state, profileId, login, scope, message, reconnectHref }
 *
 * The Twitch channel (a broadcaster id) belongs to at most one stream bot profile (stream_bot_channels). That profile's
 * "Stream bot" Twitch grant (stream_bot_twitch_grants) must be the broadcaster's own account, still active, and carry
 * `scope`. The chat filters' timeouts (moderator:manage:banned_users) and followers-only giveaways
 * (moderator:read:followers) both ask this before they are switched on, and again before each use.
 *   state  ok | no_profile | no_grant | needs_reauth | other_account | missing_scope | error
 * message is plain words for the page; reconnectHref is the Connections page, where Twitch is (re)connected and re-approved.
 * Never returns or logs a token. Tested in tests/studio-web-gaps-3.test.js.
 */
import { scopeSatisfied } from './scopes.js';
import { PLAN_WORDS } from './scope-plan.js';

export const RECONNECT_HREF = '/stream/bot/connections';
export const SCOPE_WORDS = Object.freeze({
    'moderator:manage:banned_users': 'time out viewers',
    'moderator:read:followers': 'check who follows you',
    // Wave A (core/stream-bot/channel-basics)
    'channel:read:ads': 'read your ad schedule',
    'channel:edit:commercial': 'start ad breaks',
    'channel:manage:ads': 'snooze ad breaks',
    'channel:manage:schedule': 'edit your stream schedule',
    'user:manage:whispers': 'send whispers from your account',
    'channel:manage:broadcast': 'change your title, category and tags',
    'moderator:manage:shoutouts': 'send Twitch shoutouts',
    'channel:manage:vips': 'add and remove VIPs',
    'channel:bot': 'let your own bot account post with the bot badge',
    // Wave B (core/stream-bot/moderation)
    'moderator:manage:chat_settings': 'switch chat modes in a lockdown',
    'moderator:manage:shield_mode': 'turn Shield Mode on in a lockdown',
    'moderator:manage:automod': 'allow and deny messages AutoMod held',
    'moderator:read:unban_requests': 'read unban requests',
    'moderator:manage:blocked_terms': 'add a blocked term after a sweep',
    'moderator:manage:chat_messages': 'remove chat messages',
});

export async function grantFor({ store, broadcasterId, scope }) {
    const words = SCOPE_WORDS[scope] || PLAN_WORDS[scope] || scope;
    const out = (ok, state, extra = {}, message = null) => ({ ok, state, scope, reconnectHref: RECONNECT_HREF, profileId: null, login: null, message, ...extra });
    const bid = String(broadcasterId || '');
    if (!/^\d{1,20}$/.test(bid)) return out(false, 'error', {}, 'That is not a Twitch channel.');
    try {
        const [p] = await store.profilesForChannel('twitch', bid);
        if (!p) return out(false, 'no_profile', {}, `Link this Twitch channel to your stream bot on Connections so CertiFried can ${words}.`);
        const g = await store.getTwitchGrant(p.profileId);
        const base = { profileId: p.profileId, login: g?.twitch_login || null };
        if (!g) return out(false, 'no_grant', base, `Twitch is not connected for the stream bot. Connect Twitch on Connections so CertiFried can ${words}.`);
        if (g.status !== 'active') return out(false, 'needs_reauth', base, `Twitch no longer accepts the stream bot's access. Reconnect Twitch on Connections so CertiFried can ${words}.`);
        if (String(g.twitch_user_id) !== bid) return out(false, 'other_account', base, `The stream bot's Twitch grant is for another account. Reconnect Twitch on Connections as this channel so CertiFried can ${words}.`);
        const have = new Set(Array.isArray(g.scopes) ? g.scopes : String(g.scopes || '').split(/\s+/).filter(Boolean));
        if (!scopeSatisfied(have, scope)) return out(false, 'missing_scope', base, `Your Twitch grant does not let CertiFried ${words} yet (${scope}). Reconnect Twitch on Connections and approve it.`);
        return out(true, 'ok', base, null);
    } catch {
        return out(false, 'error', {}, `CertiFried could not check your Twitch grant just now. Try again in a minute.`);
    }
}

export default { grantFor, RECONNECT_HREF, SCOPE_WORDS };
