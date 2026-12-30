/*
 * Stream bot: the public Kick API (https://api.kick.com/public) for the stream actions that Kick has.
 *
 *   createKickApi({ resolveChannel?, appToken?, fetchImpl? })
 *     setTitle(channelId, title)            PATCH  /channels { stream_title }    scope channel:write
 *     setCategory(channelId, name)          GET    /v2/categories?name=  then PATCH /channels { category_id }   channel:write
 *     deleteMessage(channelId, messageId)   DELETE /chat/{message_id}             moderation:chat_message:manage
 *     searchCategories(channelId, q)        GET    /v2/categories?name=           channel:write sign-in
 *     ban(channelId, userId, { seconds? })  POST   /moderation/bans               moderation:ban (no seconds = permanent; seconds become whole minutes, 1 to 10080)
 *     streamInfo(channelId)                 GET    /channels?broadcaster_user_id= (app token)
 *   kickRevokeRequest({ clientId, clientSecret, token, hint })   the request that ends a sign-in at Kick
 *
 * The channel's token is its Kick channel bot sign-in (services/certifried-bot/defender/channel-tokens.js
 * resolveChannel, refreshed there), the same path the chat action and the Kick timers use. When it is missing, lacks a
 * scope, or Kick rejects it, the error says so in the Connections page's words with the sign-in link (kick-scopes.js;
 * err.href is the same-origin path). Kick has no public
 * endpoint for clearing chat, clips, polls, predictions, raids, ads, announcements or shoutouts: those actions
 * are Twitch only.
 *
 * Tested in tests/stream-bot-gaps.test.js against a fake fetch.
 */

import { kickBotProblem, kickBotRejectedMessage, KICK_BOT_SIGNIN_PATH } from './kick-scopes.js';

const BASE = 'https://api.kick.com/public/v1';
const CATEGORIES_V2 = 'https://api.kick.com/public/v2/categories';

/**
 * [url, init] of the request that ends a Kick sign-in, in the only form Kick takes since 17 December 2026: the app's id
 * and secret in the header, the token in the body. Either of a sign-in's two tokens ends both.
 * https://docs.kick.com/getting-started/generating-tokens-oauth2-flow
 * @param {{ clientId: string, clientSecret: string, token: string, hint: 'access_token'|'refresh_token' }} p  the app that issued the token
 */
export function kickRevokeRequest({ clientId, clientSecret, token, hint }) {
    return ['https://id.kick.com/oauth/revoke', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}` },
        body: new URLSearchParams({ token, token_type_hint: hint }),
    }];
}

export class KickError extends Error {
    constructor(status, message, code = 'kick', extra = {}) { super(message); this.status = status; this.code = code; Object.assign(this, extra); }
}

export const KICK_WRITE_SCOPE = 'channel:write';
export const KICK_CHAT_SCOPE = 'moderation:chat_message:manage';
export const KICK_BAN_SCOPE = 'moderation:ban';

async function bodyOf(res) {
    try { return await res.json(); } catch { return null; }
}
const kickMessage = (b, status) => (b && typeof b === 'object' && (b.message || b.error) ? String(b.message || b.error).slice(0, 200) : `Kick answered HTTP ${status}`);

export function createKickApi({
    resolveChannel = null, appToken = null, fetchImpl = (...a) => fetch(...a),
} = {}) {
    async function channel(channelId, scope) {
        const resolve = resolveChannel || (await import('../../services/certifried-bot/defender/channel-tokens.js')).resolveChannel;
        const ch = await resolve(String(channelId));
        const problem = kickBotProblem(ch, scope);
        if (problem) throw new KickError(403, problem.message, problem.code, { href: problem.href, scope: problem.scope || null });
        return ch;
    }
    async function anAppToken() {
        const token = appToken ? await appToken() : await (await import('../../utils/platforms/kick.js')).getAccessToken();
        if (!token) throw new KickError(503, 'Kick did not give CertiFried an app token', 'no_app_token');
        return token;
    }
    async function send(token, method, path, { query = null, body = null, asUser = false } = {}) {
        const qs = query ? `?${new URLSearchParams(query)}` : '';
        const res = await fetchImpl(`${/^https:/.test(path) ? path : `${BASE}${path}`}${qs}`, {
            method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        const data = res.status === 204 ? null : await bodyOf(res);
        if (res.status === 401 && asUser) throw new KickError(401, kickBotRejectedMessage(), 'rejected', { href: KICK_BOT_SIGNIN_PATH });
        if (!res.ok) throw new KickError(res.status, kickMessage(data, res.status));
        return data;
    }

    /**
     * Kick's categories for a text. Version 2 takes names of 3 letters or more and does not say whether part of a name is
     * enough, so where it finds nothing the old search answers, for as long as Kick keeps it (deprecated 15 January 2026).
     */
    async function categories(token, text) {
        const listOf = (data) => (Array.isArray(data?.data) ? data.data : []);
        let problem = null;
        if (text.length >= 3) {
            try {
                const found = listOf(await send(token, 'GET', CATEGORIES_V2, { query: { name: text, limit: 100 }, asUser: true }));
                if (found.length) return found;
            } catch (err) {
                if (err.status === 401) throw err;
                problem = err;
            }
        }
        try { return listOf(await send(token, 'GET', '/categories', { query: { q: text }, asUser: true })); } catch (err) {
            if (err.status !== 404 && err.status !== 410) throw err;
            if (problem) throw problem;
            return [];
        }
    }

    async function findCategory(token, name) {
        const n = String(name || '').trim().slice(0, 100);
        if (!n) throw new KickError(400, 'No category name', 'bad_category');
        const list = await categories(token, n);
        const hit = list.find((c) => String(c.name).toLowerCase() === n.toLowerCase()) || list[0];
        if (!hit) throw new KickError(404, `Kick has no category matching "${n}"`, 'no_category');
        return { id: Number(hit.id), name: hit.name };
    }

    return {
        async setTitle(channelId, title) {
            const t = String(title || '').trim().slice(0, 140);
            if (!t) throw new KickError(400, 'The title is empty', 'empty');
            const ch = await channel(channelId, KICK_WRITE_SCOPE);
            await send(ch.token, 'PATCH', '/channels', { body: { stream_title: t }, asUser: true });
            return { title: t };
        },
        async setCategory(channelId, name) {
            const ch = await channel(channelId, KICK_WRITE_SCOPE);
            const cat = await findCategory(ch.token, name);
            await send(ch.token, 'PATCH', '/channels', { body: { category_id: cat.id }, asUser: true });
            return cat;
        },
        async deleteMessage(channelId, messageId) {
            if (!/^[A-Za-z0-9-]{1,64}$/.test(String(messageId || ''))) throw new KickError(400, 'No message to delete', 'no_message');
            const ch = await channel(channelId, KICK_CHAT_SCOPE);
            await send(ch.token, 'DELETE', `/chat/${encodeURIComponent(messageId)}`, { asUser: true });
            return { deleted: true };
        },
        async searchCategories(channelId, q) {
            const n = String(q || '').trim().slice(0, 100);
            if (n.length < 2) return [];
            const ch = await channel(channelId, KICK_WRITE_SCOPE);
            return (await categories(ch.token, n)).slice(0, 8).map((c) => ({ id: String(c.id), name: String(c.name) }));
        },
        async ban(channelId, userId, { seconds = null } = {}) {
            const uid = String(userId || '');
            if (!/^\d{1,20}$/.test(uid)) throw new KickError(400, 'That is not a Kick user id', 'bad_user');
            const body = { broadcaster_user_id: Number(channelId), user_id: Number(uid) };
            if (seconds != null) {
                const m = Math.ceil(Number(seconds) / 60);
                if (!Number.isFinite(m) || m < 1 || m > 10080) throw new KickError(400, 'A Kick timeout is 1 minute to 7 days', 'bad_duration');
                body.duration = m;
            }
            const ch = await channel(channelId, KICK_BAN_SCOPE);
            await send(ch.token, 'POST', '/moderation/bans', { body, asUser: true });
            return { banned: true, minutes: body.duration ?? null };
        },
        /** The channel's active subs, gifted ones included, as Kick shows them, or null when Kick leaves them out. Read as the streamer when they signed in. */
        async subscribers(channelId) {
            const count = async (token) => (await send(token, 'GET', '/channels', { query: { broadcaster_user_id: String(channelId) } }))?.data?.[0]?.active_subscribers_count;
            const own = await channel(channelId, 'channel:read').catch(() => null);
            const n = (own ? await count(own.token).catch(() => null) : null) ?? await count(await anAppToken());
            return Number.isInteger(n) ? n : null;
        },
        async streamInfo(channelId) {
            const data = await send(await anAppToken(), 'GET', '/channels', { query: { broadcaster_user_id: String(channelId) } });
            const c = Array.isArray(data?.data) ? data.data[0] : null;
            if (!c) throw new KickError(404, 'Kick did not find that channel', 'no_channel');
            const live = !!c.stream?.is_live;
            return {
                live, title: c.stream_title || '', category: c.category?.name || '',
                viewers: live ? Number(c.stream?.viewer_count) || 0 : 0, startedAt: live ? c.stream?.start_time || null : null,
                ...(live && c.stream?.thumbnail ? { thumbnail: c.stream.thumbnail } : {}),
            };
        },
    };
}

export default { createKickApi, kickRevokeRequest, KickError, KICK_WRITE_SCOPE, KICK_CHAT_SCOPE, KICK_BAN_SCOPE };
