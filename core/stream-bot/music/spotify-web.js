/*
 * Stream bot music: the streamer's own Spotify account through the Spotify Web API (authorization code flow, the
 * client secret kept on the server), for "pick up where I left off" (continue.js). Read-only scopes; nothing here
 * plays or controls Spotify. Separate from spotify_links (go-librespot credentials for Spotify-direct).
 *
 *   SPOTIFY_WEB_SCOPES, CALLBACK_PATH, redirectUri(base)
 *   createSpotifyAccounts({ db?, prefix, encryption, rows?, http?, now?, clientId?, clientSecret?, logger? })
 *     .configured()                              SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are set
 *     .authorizeUrl({ state, redirectUri })      Spotify's consent page
 *     .link(profileId, { code, redirectUri })    exchange the code, read /me, store the tokens encrypted → { spotifyUserId, displayName }
 *     .status(profileId)                         { linked, displayName, spotifyUserId, status, lastError, linkedAt } (never a token)
 *     .accessToken(profileId, { force })         a fresh access token (refreshed a minute before it expires), or null when
 *                                                Spotify took the access back (the row is marked 'revoked')
 *     .get(profileId, path, query)               GET https://api.spotify.com/v1<path> as the streamer → { status, data }
 *                                                (a 401 refreshes once; a 429 throws SpotifyWebError 'rate_limited')
 *     .unlink(profileId)                         delete the row (Spotify has no revoke call: spotify.com/account/apps)
 *     .exportRow(profileId)                      for /privacy: the Spotify user id, name, scopes and dates; never a token
 *
 * Tokens: utils/encryption.js (AES-256-GCM) as the light-account keys are; never logged, never in a URL. The client
 * secret goes in the Basic Authorization header of the token calls only.
 * Table: stream_bot_spotify_accounts (migrations/524_stream_bot_spotify_accounts.js). `rows` is injected by tests.
 * Tested in tests/stream-bot-music-autoplay.test.js (fake HTTP and rows) and tests/stream-bot-music-spotify-db.test.js (SQL).
 */
export const SPOTIFY_WEB_SCOPES = Object.freeze([
    'user-read-recently-played', 'user-read-playback-state', 'user-read-currently-playing', 'playlist-read-private', 'user-library-read',
]);
export const CALLBACK_PATH = '/stream/bot/music/spotify/callback';
export const redirectUri = (base = process.env.DASHBOARD_URL || 'https://certifriedmultitool.com') => `${String(base).replace(/\/+$/, '')}${CALLBACK_PATH}`;

const ACCOUNTS = 'https://accounts.spotify.com';
const API = 'https://api.spotify.com/v1';
const REFRESH_EARLY_MS = 60_000;

export class SpotifyWebError extends Error {
    constructor(code, message, extra = {}) { super(message || code); this.code = code; Object.assign(this, extra); }
}

/** fetch → { status, data, retryAfterSec }. Form bodies only (the token calls); JSON answers. */
export function defaultHttp(fetchImpl = (...a) => globalThis.fetch(...a)) {
    return async function request({ method = 'GET', url, headers = {}, form = null, timeoutMs = 15_000 }) {
        const res = await fetchImpl(url, {
            method,
            headers: { Accept: 'application/json', ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...headers },
            body: form ? new URLSearchParams(form).toString() : undefined,
            signal: AbortSignal.timeout(timeoutMs),
        });
        const text = await res.text().catch(() => '');
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { data = null; }
        return { status: res.status, data, retryAfterSec: Number(res.headers?.get?.('retry-after')) || null };
    };
}

/** The SQL rows (one per profile). */
export function sqlRows({ db, prefix = 'stream_bot_' }) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = `\`${prefix}spotify_accounts\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const COLS = { spotifyUserId: 'spotify_user_id', displayName: 'display_name', accessEnc: 'access_enc', refreshEnc: 'refresh_enc', expiresMs: 'expires_ms', scopes: 'scopes', status: 'status', lastError: 'last_error' };
    const out = (r) => (r ? {
        spotifyUserId: r.spotify_user_id, displayName: r.display_name, accessEnc: r.access_enc, refreshEnc: r.refresh_enc,
        expiresMs: r.expires_ms == null ? 0 : Number(r.expires_ms), scopes: r.scopes, status: r.status, lastError: r.last_error,
        createdAt: r.created_at, updatedAt: r.updated_at,
    } : null);
    return {
        async get(profileId) { return out((await q(`SELECT * FROM ${T} WHERE profile_id = ?`, [profileId]))[0]); },
        async upsert(profileId, f) {
            await q(`INSERT INTO ${T} (profile_id, spotify_user_id, display_name, access_enc, refresh_enc, expires_ms, scopes, status, last_error) VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', NULL)
                     ON DUPLICATE KEY UPDATE spotify_user_id = VALUES(spotify_user_id), display_name = VALUES(display_name), access_enc = VALUES(access_enc),
                     refresh_enc = VALUES(refresh_enc), expires_ms = VALUES(expires_ms), scopes = VALUES(scopes), status = 'ok', last_error = NULL`,
            [profileId, f.spotifyUserId, f.displayName, f.accessEnc, f.refreshEnc, f.expiresMs, f.scopes]);
        },
        async update(profileId, f) {
            const sets = [], params = [];
            for (const [k, col] of Object.entries(COLS)) if (f[k] !== undefined) { sets.push(`${col} = ?`); params.push(f[k]); }
            if (!sets.length) return;
            await q(`UPDATE ${T} SET ${sets.join(', ')} WHERE profile_id = ?`, [...params, profileId]);
        },
        async remove(profileId) { return (await q(`DELETE FROM ${T} WHERE profile_id = ?`, [profileId])).affectedRows > 0; },
    };
}

export function createSpotifyAccounts({
    db = null, prefix = 'stream_bot_', encryption = null, rows = null, http = defaultHttp(), now = () => Date.now(),
    clientId = () => process.env.SPOTIFY_CLIENT_ID, clientSecret = () => process.env.SPOTIFY_CLIENT_SECRET, logger = null,
} = {}) {
    const R = rows || sqlRows({ db, prefix });
    const val = (v) => String((typeof v === 'function' ? v() : v) || '');
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamMusic] ${msg}`, meta); } catch { /* ignore */ } };
    const enc = (s) => { if (!encryption) throw new SpotifyWebError('no_encryption', 'encryption is not available'); return JSON.stringify(encryption.encrypt(String(s))); };
    const dec = (s) => { if (!s || !encryption) return null; try { return encryption.decrypt(JSON.parse(s)); } catch { return null; } };
    const basic = () => `Basic ${Buffer.from(`${val(clientId)}:${val(clientSecret)}`).toString('base64')}`;
    const refreshing = new Map();   // profileId -> Promise (one refresh at a time)

    const configured = () => !!(val(clientId) && val(clientSecret));

    function authorizeUrl({ state, redirectUri: ru }) {
        const p = new URLSearchParams({ response_type: 'code', client_id: val(clientId), scope: SPOTIFY_WEB_SCOPES.join(' '), redirect_uri: ru, state, show_dialog: 'true' });
        return `${ACCOUNTS}/authorize?${p}`;
    }

    async function tokenCall(form) {
        if (!configured()) throw new SpotifyWebError('unconfigured', 'Spotify is not set up on this server');
        return http({ method: 'POST', url: `${ACCOUNTS}/api/token`, headers: { Authorization: basic() }, form });
    }

    async function link(profileId, { code, redirectUri: ru }) {
        const r = await tokenCall({ grant_type: 'authorization_code', code: String(code || ''), redirect_uri: ru });
        const t = r.data || {};
        if (r.status !== 200 || !t.access_token || !t.refresh_token) throw new SpotifyWebError('exchange_failed', `token exchange answered ${r.status}${t.error ? ` (${String(t.error).slice(0, 40)})` : ''}`);
        const me = await http({ url: `${API}/me`, headers: { Authorization: `Bearer ${t.access_token}` } });
        if (me.status !== 200 || !me.data?.id) throw new SpotifyWebError('me_failed', `/me answered ${me.status}`);
        const fields = {
            spotifyUserId: String(me.data.id).slice(0, 64), displayName: String(me.data.display_name || me.data.id).slice(0, 100),
            accessEnc: enc(t.access_token), refreshEnc: enc(t.refresh_token), expiresMs: now() + Math.max(60, Number(t.expires_in) || 3600) * 1000,
            scopes: String(t.scope || '').slice(0, 300),
        };
        await R.upsert(profileId, fields);
        return { spotifyUserId: fields.spotifyUserId, displayName: fields.displayName };
    }

    async function status(profileId) {
        const r = await R.get(profileId);
        if (!r) return { linked: false };
        return { linked: r.status !== 'revoked', displayName: r.displayName || null, spotifyUserId: r.spotifyUserId || null, status: r.status, lastError: r.lastError || null,
            linkedAt: r.createdAt ? new Date(r.createdAt).toISOString() : null };
    }

    async function refresh(profileId, row) {
        const refreshToken = dec(row.refreshEnc);
        if (!refreshToken) { await R.update(profileId, { status: 'revoked', lastError: 'The saved Spotify access could not be read. Connect Spotify again.' }); return null; }
        const r = await tokenCall({ grant_type: 'refresh_token', refresh_token: refreshToken });
        const t = r.data || {};
        if (r.status === 400 && t.error === 'invalid_grant') {
            await R.update(profileId, { status: 'revoked', lastError: 'Spotify took the access back. Connect Spotify again.' });
            log('info', 'spotify access revoked', { profileId });
            return null;
        }
        if (r.status !== 200 || !t.access_token) throw new SpotifyWebError('refresh_failed', `token refresh answered ${r.status}`, { retryAfterSec: r.retryAfterSec });
        await R.update(profileId, {
            accessEnc: enc(t.access_token), expiresMs: now() + Math.max(60, Number(t.expires_in) || 3600) * 1000,
            ...(t.refresh_token ? { refreshEnc: enc(t.refresh_token) } : {}), status: 'ok', lastError: null,
        });
        return t.access_token;
    }

    async function accessToken(profileId, { force = false } = {}) {
        const row = await R.get(profileId);
        if (!row || row.status === 'revoked') return null;
        if (!force && row.expiresMs - REFRESH_EARLY_MS > now()) {
            const a = dec(row.accessEnc);
            if (a) return a;
        }
        if (!refreshing.has(profileId)) {
            const p = refresh(profileId, row).finally(() => refreshing.delete(profileId));
            refreshing.set(profileId, p);
        }
        return refreshing.get(profileId);
    }

    async function get(profileId, path, query = null) {
        const qs = query ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]))}` : '';
        const url = `${API}${path}${qs}`;
        let token = await accessToken(profileId);
        if (!token) throw new SpotifyWebError('not_linked', 'Spotify is not connected');
        let r = await http({ url, headers: { Authorization: `Bearer ${token}` } });
        if (r.status === 401) {
            token = await accessToken(profileId, { force: true });
            if (!token) throw new SpotifyWebError('not_linked', 'Spotify is not connected');
            r = await http({ url, headers: { Authorization: `Bearer ${token}` } });
        }
        if (r.status === 429) throw new SpotifyWebError('rate_limited', 'Spotify asked us to slow down', { retryAfterSec: r.retryAfterSec });
        return { status: r.status, data: r.status === 204 ? null : r.data };
    }

    async function unlink(profileId) { refreshing.delete(profileId); return R.remove(profileId); }

    async function exportRow(profileId) {
        const r = await R.get(profileId);
        return r ? { spotify_user_id: r.spotifyUserId, display_name: r.displayName, scopes: r.scopes, status: r.status, created_at: r.createdAt || null, updated_at: r.updatedAt || null } : null;
    }

    return { configured, authorizeUrl, link, status, accessToken, get, unlink, exportRow };
}

export default { createSpotifyAccounts, sqlRows, defaultHttp, SpotifyWebError, SPOTIFY_WEB_SCOPES, CALLBACK_PATH, redirectUri };
