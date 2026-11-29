/*
 * Wave A: a streamer's own bot account. Instead of CertiFried's shared chat bot, the channel bot and the stream bot can post in
 * the streamer's channel as a second Twitch or Kick account the streamer owns ("MapleBot" rather than "CertiFried"). Reading chat
 * stays with the shared bot (it already joins every channel); only sending changes. If the own bot is not linked, not working, or
 * a send fails, the shared bot sends instead, and the page says why (status + last_error).
 *
 * Twitch: the bot account signs in through the stream bot's existing callback (/auth/twitch/streambot/callback, multiplexed by a
 *   session flag, so no new redirect URL on the Twitch app) with user:bot, user:read:chat and user:write:chat, and sends with
 *   POST /helix/chat/messages (sender_id = the bot, broadcaster_id = the channel). The streamer's own grant carries channel:bot
 *   (STREAM_BOT_SCOPES), which lets the bot post without being a moderator and shows the bot badge.
 * Kick: the bot account signs in through the Kick channel bot's existing callback (/tokes-bot/auth/kick/callback, the same trick)
 *   with user:read and chat:write, and sends with POST /public/v1/chat { type: 'user', broadcaster_user_id }.
 * Tokens are encrypted (utils/encryption.js, like the Stream bot grant) and never logged or sent to a page.
 *
 *   createBotAccounts({ db, encryption, prefix, fetchImpl, now, twitchClient, kickClient, logger })
 *     .link(profileId, platform, { userId, login, accessToken, refreshToken, expiresAt, scopes })
 *     .view(profileId)                → { twitch: { login, status, error, lastUsedAt } | null, kick: … }   (no tokens)
 *     .unlink(profileId, platform)
 *     .send({ platform, channelId, text, fallback })  → { ok, via: 'own' | 'shared' | 'none', error? }
 *         the own bot when one is linked for the profile that owns the channel; otherwise / on failure `fallback()`
 *     .isOwnBot(platform, userId)     synchronous: true for a linked own bot's account (the chat loop guard)
 *     .load()                         fill the isOwnBot set (start-up)
 *   getBotAccounts()                  the process-wide instance (utils/db.js + utils/encryption.js)
 * Table: stream_bot_bot_accounts (migration 503). Tested in tests/wave-a-bot-accounts.test.js with a fake db and fetch.
 */
export const TWITCH_BOT_SCOPES = Object.freeze(['user:bot', 'user:read:chat', 'user:write:chat']);
export const KICK_BOT_SCOPES = Object.freeze(['user:read', 'chat:write']);
const CHANNEL_TTL_MS = 60_000;
const EARLY_MS = 5 * 60_000;

export function createBotAccounts({ db, encryption = null, prefix = 'stream_bot_', fetchImpl = (...a) => fetch(...a), now = () => Date.now(),
    twitchClient = { id: process.env.TWITCH_CLIENT_ID, secret: process.env.TWITCH_CLIENT_SECRET },
    kickClient = { id: process.env.KICK_BOT_CLIENT_ID || process.env.KICK_CLIENT_ID, secret: process.env.KICK_BOT_CLIENT_SECRET || process.env.KICK_CLIENT_SECRET },
    logger = null } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = `\`${prefix}bot_accounts\``;
    const C = `\`${prefix}channels\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const enc = (s) => (s == null || !encryption ? null : JSON.stringify(encryption.encrypt(String(s))));
    const dec = (s) => { if (s == null || !encryption) return null; try { return encryption.decrypt(JSON.parse(s)); } catch { return null; } };
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotOwnBot] ${msg}`, meta); } catch { /* ignore */ } };
    const own = new Set();                 // 'platform:userId'
    const byChannel = new Map();           // 'platform:channelId' -> { at, row | null }
    let available = null;
    let loadedAt = 0;

    async function ready() {
        if (available !== null) return available;
        try { await q(`SELECT 1 FROM ${T} LIMIT 1`); available = true; } catch { available = false; }
        return available;
    }
    const forgetChannels = () => byChannel.clear();

    async function load() {
        if (!(await ready())) return 0;
        const rows = await q(`SELECT platform, bot_user_id FROM ${T}`);
        own.clear();
        for (const r of rows) own.add(`${r.platform}:${r.bot_user_id}`);
        loadedAt = now();
        return own.size;
    }

    async function rowForChannel(platform, channelId) {
        const k = `${platform}:${channelId}`;
        const hit = byChannel.get(k);
        if (hit && now() - hit.at < CHANNEL_TTL_MS) return hit.row;
        let row = null;
        if (await ready()) {
            row = (await q(`SELECT b.* FROM ${C} c JOIN ${T} b ON b.profile_id = c.profile_id AND b.platform = c.platform
                WHERE c.platform = ? AND c.platform_user_id = ? LIMIT 1`, [platform, String(channelId)]))[0] || null;
        }
        byChannel.set(k, { at: now(), row });
        if (byChannel.size > 5000) byChannel.clear();
        return row;
    }

    async function setStatus(row, status, error = null) {
        row.status = status; row.last_error = error;
        await q(`UPDATE ${T} SET status = ?, last_error = ? WHERE id = ?`, [status, error ? String(error).slice(0, 300) : null, row.id]).catch(() => {});
    }

    async function refresh(row) {
        const rt = dec(row.refresh_token);
        if (!rt) throw Object.assign(new Error('the bot account has no refresh token; link it again'), { code: 'needs_reauth' });
        const tw = row.platform === 'twitch';
        const res = await fetchImpl(tw ? 'https://id.twitch.tv/oauth2/token' : 'https://id.kick.com/oauth/token', {
            method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt, client_id: (tw ? twitchClient.id : kickClient.id) || '', client_secret: (tw ? twitchClient.secret : kickClient.secret) || '' }).toString(),
        });
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        if (res.status === 400 || res.status === 401) throw Object.assign(new Error(`${tw ? 'Twitch' : 'Kick'} no longer accepts the bot account's sign-in; link it again`), { code: 'needs_reauth' });
        if (!res.ok || !body?.access_token) throw Object.assign(new Error(`${tw ? 'Twitch' : 'Kick'} did not renew the bot account's access (HTTP ${res.status})`), { code: 'down' });
        const exp = new Date(now() + (Number(body.expires_in) || 3600) * 1000);
        await q(`UPDATE ${T} SET access_token = ?, refresh_token = ?, expires_at = ? WHERE id = ?`, [enc(body.access_token), enc(body.refresh_token || rt), exp, row.id]);
        row.access_token = enc(body.access_token); row.refresh_token = enc(body.refresh_token || rt); row.expires_at = exp;
        return body.access_token;
    }

    async function tokenOf(row, force = false) {
        const left = row.expires_at ? new Date(row.expires_at).getTime() - now() : 0;
        const t = dec(row.access_token);
        if (!force && t && left > EARLY_MS) return t;
        return refresh(row);
    }

    // replyTo (Wave H #45, a threaded reply): Twitch reply_parent_message_id, Kick reply_to_message_id.
    async function post(row, token, channelId, text, replyTo = null) {
        if (row.platform === 'twitch') {
            return fetchImpl('https://api.twitch.tv/helix/chat/messages', {
                method: 'POST', headers: { 'Client-Id': twitchClient.id || '', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ broadcaster_id: String(channelId), sender_id: String(row.bot_user_id), message: text, ...(replyTo ? { reply_parent_message_id: replyTo } : {}) }),
            });
        }
        return fetchImpl('https://api.kick.com/public/v1/chat', {
            method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ broadcaster_user_id: Number(channelId), content: text, type: 'user', ...(replyTo ? { reply_to_message_id: replyTo } : {}) }),
        });
    }

    /** One send with the own bot. → { ok } or { ok: false, error, broken } */
    async function sendOwn(row, channelId, text, replyTo = null) {
        let token;
        try { token = await tokenOf(row); } catch (err) { return { ok: false, error: err.message, broken: err.code === 'needs_reauth' }; }
        let res = await post(row, token, channelId, text, replyTo);
        if (res.status === 401) {
            try { token = await tokenOf(row, true); } catch (err) { return { ok: false, error: err.message, broken: err.code === 'needs_reauth' }; }
            res = await post(row, token, channelId, text, replyTo);
        }
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        const name = row.platform === 'twitch' ? 'Twitch' : 'Kick';
        if (res.status === 401) return { ok: false, error: `${name} refused the bot account's sign-in; link it again`, broken: true };
        if (res.status === 403) return { ok: false, error: `${name} does not let the bot account post here (is it banned or blocked in this channel?)`, broken: true };
        if (!res.ok) return { ok: false, error: `${name} answered HTTP ${res.status}${body?.message ? `: ${String(body.message).slice(0, 150)}` : ''}`, broken: false };
        const d = Array.isArray(body?.data) ? body.data[0] : body?.data;
        if (d && d.is_sent === false) return { ok: false, error: `${name} did not send it${d.drop_reason?.message ? `: ${String(d.drop_reason.message).slice(0, 150)}` : ''}`, broken: false };
        return { ok: true };
    }

    return {
        load, ready, TWITCH_BOT_SCOPES, KICK_BOT_SCOPES,
        isOwnBot(platform, userId) { return userId != null && own.has(`${platform}:${userId}`); },

        async link(profileId, platform, { userId, login, accessToken, refreshToken = null, expiresAt = null, scopes = '' }) {
            if (!['twitch', 'kick'].includes(platform)) throw new Error('bad platform');
            await q(`INSERT INTO ${T} (profile_id, platform, bot_user_id, bot_login, access_token, refresh_token, expires_at, scopes, status, last_error)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL)
                     ON DUPLICATE KEY UPDATE bot_user_id = VALUES(bot_user_id), bot_login = VALUES(bot_login), access_token = VALUES(access_token),
                       refresh_token = VALUES(refresh_token), expires_at = VALUES(expires_at), scopes = VALUES(scopes), status = 'active', last_error = NULL, linked_at = CURRENT_TIMESTAMP`,
                [profileId, platform, String(userId), String(login || '').slice(0, 64), enc(accessToken), enc(refreshToken), expiresAt, String(scopes || '').slice(0, 500)]);
            own.add(`${platform}:${userId}`);
            forgetChannels();
        },
        async view(profileId) {
            const out = { twitch: null, kick: null };
            if (!(await ready())) return { ...out, unavailable: true };
            for (const r of await q(`SELECT platform, bot_user_id, bot_login, status, last_error, last_used_at, linked_at FROM ${T} WHERE profile_id = ?`, [profileId])) {
                out[r.platform] = { login: r.bot_login, userId: String(r.bot_user_id), status: r.status, error: r.last_error || null,
                    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null, linkedAt: r.linked_at ? new Date(r.linked_at).toISOString() : null };
            }
            return out;
        },
        /** The stored access token (Twitch revoke on unlink). Never sent to a page. */
        async tokenFor(profileId, platform) {
            if (!(await ready())) return null;
            const r = (await q(`SELECT access_token FROM ${T} WHERE profile_id = ? AND platform = ?`, [profileId, platform]))[0];
            return r ? dec(r.access_token) : null;
        },
        async unlink(profileId, platform) {
            if (!(await ready())) return false;
            const r = await q(`DELETE FROM ${T} WHERE profile_id = ? AND platform = ?`, [profileId, platform]);
            forgetChannels();
            await load().catch(() => {});
            return r.affectedRows > 0;
        },
        async deleteProfile(profileId) {
            if (!(await ready())) return 0;
            const r = await q(`DELETE FROM ${T} WHERE profile_id = ?`, [profileId]);
            forgetChannels();
            return r.affectedRows;
        },

        async send({ platform, channelId, text, fallback = null, replyTo = null }) {
            const msg = String(text ?? '').slice(0, 500);
            const parent = replyTo && /^[A-Za-z0-9-]{1,64}$/.test(String(replyTo)) ? String(replyTo) : null;
            const viaShared = async (why) => {
                if (!fallback) return { ok: false, via: 'none', error: why || 'no bot to send with' };
                const r = await fallback(msg, parent ? { replyTo: parent } : undefined);
                const ok = r === undefined ? true : (typeof r === 'object' ? !!r.ok : !!r);
                return { ...(typeof r === 'object' && r ? r : {}), ok, via: 'shared', ownError: why || null };
            };
            if (!['twitch', 'kick'].includes(platform) || !msg.trim()) return viaShared(null);
            // Links can happen in another process (the sign-in callback): re-read the list every minute. No own bots: no lookups.
            if (now() - loadedAt > CHANNEL_TTL_MS) { loadedAt = now(); await load().catch(() => {}); forgetChannels(); }
            if (!own.size) return viaShared(null);
            let row = null;
            try { row = await rowForChannel(platform, channelId); } catch { row = null; }
            if (!row || row.status === 'needs_reauth') return viaShared(row ? row.last_error : null);
            let r;
            try { r = await sendOwn(row, channelId, msg, parent); } catch (err) { r = { ok: false, error: `the bot account could not send: ${String(err?.message || '').slice(0, 120)}`, broken: false }; }
            if (r.ok) {
                if (row.status !== 'active' || row.last_error) await setStatus(row, 'active', null);
                q(`UPDATE ${T} SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?`, [row.id]).catch(() => {});
                return { ok: true, via: 'own' };
            }
            await setStatus(row, r.broken ? 'needs_reauth' : 'active', r.error);
            log('info', 'own bot send failed; the shared bot sends instead', { platform, broken: !!r.broken });
            return viaShared(r.error);
        },
        _own: own, _forget: forgetChannels,
    };
}

let instance = null;
export function getBotAccounts() {
    if (instance) return instance;
    instance = (async () => {
        const [{ default: pool }, { default: encryption }, { default: logger }] = await Promise.all([
            import('../../../utils/db.js'), import('../../../utils/encryption.js'), import('../../../utils/logger.js')]);
        const b = createBotAccounts({ db: pool, encryption, logger });
        await b.load().catch(() => {});
        return b;
    })().catch((err) => { instance = null; throw err; });
    return instance;
}

/** Synchronous loop guard for chat receivers; false until getBotAccounts() has loaded once. */
let loaded = null;
export function isOwnBotSync(platform, userId) { return !!loaded?.isOwnBot(platform, userId); }
export async function primeBotAccounts() { loaded = await getBotAccounts(); return loaded; }

/**
 * A reply function that tries the channel's own bot account first: (text) => Promise. The shared bot's `reply` is the fallback,
 * so a missing table, an unlinked or broken own bot, or any error still answers in chat. Used by the channel bot
 * (services/certifried-bot/command-handler.js).
 */
export function ownBotReply(platform, channelId, sharedReply) {
    return async (text, opts) => {
        try {
            const b = loaded || await primeBotAccounts();
            const r = await b.send({ platform, channelId: String(channelId), text, replyTo: opts?.replyTo || null,
                fallback: async (m, o) => { const x = await sharedReply(m, o); return { ok: x === undefined ? true : (x && typeof x === 'object' ? !!x.ok : !!x) }; } });
            return r;
        } catch {
            return sharedReply(text, opts);
        }
    };
}

export default { createBotAccounts, getBotAccounts, isOwnBotSync, primeBotAccounts, ownBotReply, TWITCH_BOT_SCOPES, KICK_BOT_SCOPES };
