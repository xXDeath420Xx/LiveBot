/*
 * Stream highlights: the two documented Twitch Helix calls highlights use. No private GQL, no VOD download.
 *
 *   createHighlightTwitch({ auth, fetchImpl, clientId, clientSecret, now })
 *     .findVod(profileId, { userId, streamId, startedAt })   GET  /helix/videos?user_id&type=archive   (any token)
 *         → { id, url, createdAt: Date, durationS } | null     matched on stream_id, else created_at within 15 minutes
 *     .clipFromVod(profileId, { vodId, vodOffsetS, durationS, title })
 *                                                            POST /helix/videos/clips                  channel:manage:clips
 *         → { id, url, editUrl }                             ("Create Clip From VOD": works after the stream ended;
 *                                                             POST /helix/clips with clips:edit only clips a live stream)
 *
 * The streamer's own Stream bot grant is used (auth = core/stream-bot/twitch-auth.js). Get Videos falls back to an app
 * access token when the streamer has no grant. Errors carry Twitch's message, never a token.
 * Tested in tests/stream-highlights.test.js with a fake fetch.
 */
import { parseTwitchDuration } from './rank.js';

export const CLIP_SCOPE = 'channel:manage:clips';
const HELIX = 'https://api.twitch.tv/helix';

export class HighlightTwitchError extends Error {
    constructor(status, message, code = 'twitch') { super(message); this.status = status; this.code = code; }
}

export function createHighlightTwitch({ auth = null, fetchImpl = (...a) => fetch(...a), clientId = process.env.TWITCH_CLIENT_ID, clientSecret = process.env.TWITCH_CLIENT_SECRET, now = () => Date.now() } = {}) {
    let app = null;   // { token, until }

    async function appToken() {
        if (app && app.until > now()) return app.token;
        if (!clientId || !clientSecret) throw new HighlightTwitchError(503, 'Twitch is not set up on this server', 'no_app');
        const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials' });
        const res = await fetchImpl('https://id.twitch.tv/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.access_token) throw new HighlightTwitchError(502, 'Twitch did not give an app token', 'app_token');
        app = { token: data.access_token, until: now() + Math.max(60, Number(data.expires_in) || 3600) * 1000 - 60_000 };
        return app.token;
    }
    async function userToken(profileId, need = []) {
        if (!auth) return null;
        try { return await auth.token(profileId, { need }); } catch (err) {
            if (need.length) throw new HighlightTwitchError(403, err?.message || 'The Stream bot Twitch grant cannot do this', err?.code || 'grant');
            return null;
        }
    }
    async function call(method, path, tokenValue, query) {
        const qs = new URLSearchParams();
        for (const [k, v] of Object.entries(query || {})) if (v != null && v !== '') qs.set(k, String(v));
        const res = await fetchImpl(`${HELIX}${path}?${qs}`, { method, headers: { 'Client-Id': clientId || '', Authorization: `Bearer ${tokenValue}` } });
        const data = await res.json().catch(() => null);
        if (!res.ok) throw new HighlightTwitchError(res.status, String(data?.message || data?.error || `Twitch answered HTTP ${res.status}`).slice(0, 200));
        return data;
    }

    return {
        async findVod(profileId, { userId, streamId = null, startedAt }) {
            if (!/^\d{1,20}$/.test(String(userId || ''))) return null;
            const grant = await userToken(profileId);
            const tok = grant?.token || await appToken();
            const data = await call('GET', '/videos', tok, { user_id: userId, type: 'archive', first: 20 });
            const list = Array.isArray(data?.data) ? data.data : [];
            const start = new Date(startedAt).getTime();
            const hit = (streamId && list.find((v) => String(v.stream_id || '') === String(streamId)))
                || list.find((v) => Math.abs(new Date(v.created_at).getTime() - start) <= 15 * 60_000);
            if (!hit) return null;
            return { id: String(hit.id), url: String(hit.url || `https://www.twitch.tv/videos/${hit.id}`), createdAt: new Date(hit.created_at), durationS: parseTwitchDuration(hit.duration) };
        },

        async clipFromVod(profileId, { vodId, vodOffsetS, durationS = 30, title }) {
            if (!/^\d{1,20}$/.test(String(vodId || ''))) throw new HighlightTwitchError(400, 'This stream has no Twitch VOD to clip from', 'no_vod');
            const grant = await userToken(profileId, [CLIP_SCOPE]);
            const dur = Math.max(5, Math.min(60, Number(durationS) || 30));
            const offset = Math.max(Math.ceil(dur), Math.round(Number(vodOffsetS) || 0));
            const data = await call('POST', '/videos/clips', grant.token, {
                editor_id: grant.userId, broadcaster_id: grant.userId, vod_id: vodId, vod_offset: offset, duration: dur, title: String(title || 'Highlight').slice(0, 100),
            });
            const c = data?.data?.[0];
            if (!c?.id) throw new HighlightTwitchError(502, 'Twitch did not return a clip');
            return { id: String(c.id), url: `https://clips.twitch.tv/${encodeURIComponent(c.id)}`, editUrl: c.edit_url ? String(c.edit_url) : null };
        },
    };
}

export default { createHighlightTwitch, CLIP_SCOPE, HighlightTwitchError };
