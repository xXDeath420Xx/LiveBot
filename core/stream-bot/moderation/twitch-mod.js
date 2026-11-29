/*
 * The Twitch Helix calls Wave B moderation adds, made with the streamer's own Stream bot grant through helix.call (the token is
 * refreshed before use; the broadcaster acts as their own moderator). All documented Helix endpoints; no private GQL.
 *
 *   createTwitchMod({ helix })
 *     chatSettingsNow(pid)                      GET    /chat/settings                       (no scope; moderator fields need one)
 *     chatSettings(pid, body)                   PATCH  /chat/settings                       moderator:manage:chat_settings
 *     shieldNow(pid) / shield(pid, on)          GET / PUT /moderation/shield_mode           moderator:read|manage:shield_mode
 *     automodLevelNow(pid) / setAutomodLevel(pid, n)   GET / PUT /moderation/automod/settings   moderator:read|manage:automod_settings
 *     automodMessage(pid, msgId, allow)         POST   /moderation/automod/message          moderator:manage:automod
 *     unbanRequests(pid, { status })            GET    /moderation/unban_requests           moderator:read:unban_requests
 *     resolveUnbanRequest(pid, id, approve, text)   PATCH /moderation/unban_requests        moderator:manage:unban_requests
 *     unban(pid, userId)                        DELETE /moderation/bans                     moderator:manage:banned_users
 *     addBlockedTerm(pid, text) → id / removeBlockedTerm(pid, id)   POST / DELETE /moderation/blocked_terms   moderator:manage:blocked_terms
 *     users(pid, ids[]) → [{ id, login, name, createdAt }]        GET /users (no scope)
 *     clipOwners(pid, slugs[]) → { slug: login }                  GET /clips?id= (no scope)
 *
 * A missing scope comes back from helix.call as err.code 'missing_scope' (twitch-auth.js); `words(err)` turns that into
 * "Reconnect Twitch to enable …" (core/stream-bot/scope-plan.js reconnectPrompt) for the pages and the mod log.
 * Tested in tests/wave-b-automod-unban.test.js against a fake helix.
 */
import { reconnectPrompt } from '../scope-plan.js';

export const MOD_SCOPES = Object.freeze({
    chatSettings: 'moderator:manage:chat_settings', shield: 'moderator:manage:shield_mode', shieldRead: 'moderator:read:shield_mode',
    automodSettings: 'moderator:manage:automod_settings', automodRead: 'moderator:read:automod_settings', automod: 'moderator:manage:automod',
    unbanRead: 'moderator:read:unban_requests', unbanManage: 'moderator:manage:unban_requests', ban: 'moderator:manage:banned_users',
    blockedTerms: 'moderator:manage:blocked_terms', chat: 'moderator:manage:chat_messages',
});
const FEATURE = Object.freeze({
    [MOD_SCOPES.chatSettings]: 'chat modes in a lockdown', [MOD_SCOPES.shield]: 'Shield Mode in a lockdown', [MOD_SCOPES.shieldRead]: 'Shield Mode in a lockdown',
    [MOD_SCOPES.automodSettings]: 'AutoMod level changes in a lockdown', [MOD_SCOPES.automodRead]: 'AutoMod level changes in a lockdown',
    [MOD_SCOPES.automod]: 'the AutoMod queue', [MOD_SCOPES.unbanRead]: 'unban requests', [MOD_SCOPES.unbanManage]: 'unban requests',
    [MOD_SCOPES.ban]: 'timeouts and bans', [MOD_SCOPES.blockedTerms]: 'blocked terms from a sweep', [MOD_SCOPES.chat]: 'removing messages',
});

/** Plain words for an error from these calls. */
export function words(err) {
    if (err?.code === 'missing_scope') {
        const scope = (err.missing || [])[0] || null;
        return reconnectPrompt('twitch', FEATURE[scope] || 'this', scope || 'a permission', ['x']) || 'Reconnect Twitch to enable this.';
    }
    if (err?.code === 'no_grant') return 'Connect Twitch on the Connections page first.';
    if (err?.code === 'needs_reauth') return 'Reconnect Twitch on the Connections page.';
    return String(err?.message || 'Twitch refused that.').slice(0, 200);
}

const LOGIN_OK = /^[a-z0-9_]{1,25}$/;

export function createTwitchMod({ helix }) {
    const call = (pid, method, path, o) => helix.call(pid, method, path, o);
    const mod = (me) => ({ broadcaster_id: me.userId, moderator_id: me.userId });
    return {
        async chatSettingsNow(pid) {
            const { data } = await call(pid, 'GET', '/chat/settings', { query: mod });
            return data?.data?.[0] || {};
        },
        async chatSettings(pid, body) {
            await call(pid, 'PATCH', '/chat/settings', { query: mod, body, need: [MOD_SCOPES.chatSettings] });
        },
        async shieldNow(pid) {
            const { data } = await call(pid, 'GET', '/moderation/shield_mode', { query: mod, need: [MOD_SCOPES.shieldRead] });
            return !!data?.data?.[0]?.is_active;
        },
        async shield(pid, on) {
            await call(pid, 'PUT', '/moderation/shield_mode', { query: mod, body: { is_active: !!on }, need: [MOD_SCOPES.shield] });
        },
        async automodLevelNow(pid) {
            const { data } = await call(pid, 'GET', '/moderation/automod/settings', { query: mod, need: [MOD_SCOPES.automodRead] });
            const v = data?.data?.[0]?.overall_level;
            return v == null ? null : Number(v);
        },
        async setAutomodLevel(pid, level) {
            const n = Math.max(0, Math.min(4, Math.round(Number(level) || 0)));
            await call(pid, 'PUT', '/moderation/automod/settings', { query: mod, body: { overall_level: n }, need: [MOD_SCOPES.automodSettings] });
        },
        async automodMessage(pid, msgId, allow) {
            if (!/^[A-Za-z0-9-]{1,64}$/.test(String(msgId || ''))) throw Object.assign(new Error('That held message is not valid.'), { code: 'bad_message' });
            await call(pid, 'POST', '/moderation/automod/message', { body: (me) => ({ user_id: me.userId, msg_id: String(msgId), action: allow ? 'ALLOW' : 'DENY' }), need: [MOD_SCOPES.automod] });
        },
        async unbanRequests(pid, { status = 'pending', first = 50 } = {}) {
            const st = ['pending', 'approved', 'denied', 'acknowledged', 'canceled'].includes(status) ? status : 'pending';
            const { data } = await call(pid, 'GET', '/moderation/unban_requests', { query: (me) => ({ ...mod(me), status: st, first: Math.min(100, first) }), need: [MOD_SCOPES.unbanRead] });
            return (data?.data || []).map((r) => ({
                id: String(r.id), user: { id: String(r.user_id), login: r.user_login, name: r.user_name || r.user_login }, text: String(r.text || '').slice(0, 1000),
                status: r.status, createdAt: r.created_at || null, resolvedAt: r.resolved_at || null, resolutionText: r.resolution_text || null,
                moderator: r.moderator_name || r.moderator_login || null,
            }));
        },
        async resolveUnbanRequest(pid, id, approve, text = '') {
            if (!/^[A-Za-z0-9-]{1,64}$/.test(String(id || ''))) throw Object.assign(new Error('That unban request is not valid.'), { code: 'bad_request' });
            const t = String(text || '').trim().slice(0, 500);
            await call(pid, 'PATCH', '/moderation/unban_requests', {
                query: (me) => ({ ...mod(me), unban_request_id: String(id), status: approve ? 'approved' : 'denied', ...(t ? { resolution_text: t } : {}) }),
                need: [MOD_SCOPES.unbanManage],
            });
        },
        async unban(pid, userId) {
            if (!/^\d{1,20}$/.test(String(userId || ''))) throw Object.assign(new Error('That is not a Twitch user id.'), { code: 'bad_user' });
            await call(pid, 'DELETE', '/moderation/bans', { query: (me) => ({ ...mod(me), user_id: String(userId) }), need: [MOD_SCOPES.ban] });
        },
        async addBlockedTerm(pid, text) {
            const t = String(text || '').trim();
            if (t.length < 2 || t.length > 500) throw Object.assign(new Error('A blocked term is 2 to 500 characters.'), { code: 'bad_term' });
            const { data } = await call(pid, 'POST', '/moderation/blocked_terms', { query: mod, body: { text: t }, need: [MOD_SCOPES.blockedTerms] });
            return data?.data?.[0]?.id ? String(data.data[0].id) : null;
        },
        async removeBlockedTerm(pid, id) {
            await call(pid, 'DELETE', '/moderation/blocked_terms', { query: (me) => ({ ...mod(me), id: String(id) }), need: [MOD_SCOPES.blockedTerms] });
        },
        async users(pid, ids) {
            const list = [...new Set((ids || []).map(String).filter((x) => /^\d{1,20}$/.test(x)))].slice(0, 100);
            if (!list.length) return [];
            const { data } = await call(pid, 'GET', `/users?${list.map((id) => `id=${encodeURIComponent(id)}`).join('&')}`, {});
            return (data?.data || []).map((u) => ({ id: String(u.id), login: u.login, name: u.display_name || u.login, createdAt: u.created_at || null }));
        },
        async clipOwners(pid, slugs) {
            const list = [...new Set((slugs || []).filter((s) => /^[A-Za-z0-9_-]{3,100}$/.test(s)))].slice(0, 10);
            if (!list.length) return {};
            const { data } = await call(pid, 'GET', `/clips?${list.map((s) => `id=${encodeURIComponent(s)}`).join('&')}`, {});
            const out = {};
            for (const c of data?.data || []) {
                const login = String(c.broadcaster_name || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
                if (c.id && LOGIN_OK.test(login)) out[c.id] = login;
            }
            return out;
        },
    };
}

export default { createTwitchMod, MOD_SCOPES, words };
