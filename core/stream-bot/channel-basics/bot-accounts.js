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
 *   The channel's OWN Kick account needs no sign-in here: its row holds no token, and it posts the same way with the Kick sign-in
 *   the channel already has (Connections; chat:write). A second authorization of the same Kick app for the same account, renewed on
 *   its own, could end the first one, so none is ever used. docs.kick.com/apis/chat: "as a Bot account or your User account".
 * Tokens are encrypted (utils/encryption.js, like the Stream bot grant) and never logged or sent to a page.
 *
 * Reply as the streamer (owner-approved 2026-12-10): the linked account may be the channel's OWN account (a "self" link, derived by
 * comparing bot_user_id with the profile's stream_bot_channels row; no column). Everything the own bot sends then posts as the
 * streamer, through the same routing. The loop guard differs: a separate bot account's chat is ignored outright, as before; for a
 * self link only the echoes of CertiFried's own sends are ignored (self-echo.js: the returned message id, or a short pending text
 * record made before the send, shared across processes on the cache bus), so the streamer's own lines still work.
 *
 *   createBotAccounts({ db, encryption, prefix, fetchImpl, now, twitchClient, kickClient, kickSignIn, logger })
 *     kickSignIn(channelId) → { token, scopes, accountId } | null   the channel's Kick sign-in (defender/channel-tokens.js)
 *     .link(profileId, platform, { userId, login, accessToken, refreshToken, expiresAt, scopes })
 *     .view(profileId)                → { twitch: { login, status, error, lastUsedAt, self, shared, otherChannels } | null, kick: … }
 *                                        (no tokens). self: it is the channel's own account and only that, so replies come from
 *                                        the streamer and their own chat still works. shared: the channel's own account, but also
 *                                        another profile's separate bot, so all of its chat is ignored. otherChannels: logins of
 *                                        the profile's other channels on that platform, where it posts as this account.
 *     .unlink(profileId, platform)
 *     .unlinkSelf(profileId, platform, channelId)   the channel was unlinked: its self link goes too
 *     .send({ platform, channelId, text, fallback, echo })  → { ok, via: 'own' | 'shared' | 'none', error?, self?, messageId? }
 *         echo: false for a line the streamer typed (the Live page box): no echo record, so it is handled like any line of theirs
 *         the own bot when one is linked for the profile that owns the channel; otherwise / on failure `fallback()`
 *     .isOwnBot(platform, userId, line?)  synchronous loop guard: true = ignore this chat line. A separate bot account: always.
 *                                     A self link: only when line ({ channelId, messageId, text, sourceMessageId,
 *                                     sourceChannelId }) is the echo of a send. Every own-bot send is noted (self-echo.js).
 *     .load()                         fill the isOwnBot sets (start-up; again when another process links or unlinks)
 *   getBotAccounts()                  the process-wide instance (utils/db.js + utils/encryption.js)
 * Table: stream_bot_bot_accounts (migration 503). Tested in tests/wave-a-bot-accounts.test.js with a fake db and fetch.
 */
import { selfEchoes, echoLine } from './self-echo.js';
import { kickBotProblem, kickBotRejectedMessage } from '../kick-scopes.js';
import { registerInvalidator, publishInvalidate } from '../../cache-bus.js';

export const TWITCH_BOT_SCOPES = Object.freeze(['user:bot', 'user:read:chat', 'user:write:chat']);
export const KICK_BOT_SCOPES = Object.freeze(['user:read', 'chat:write']);
const CHANNEL_TTL_MS = 60_000;
const EARLY_MS = 5 * 60_000;

export function createBotAccounts({ db, encryption = null, prefix = 'stream_bot_', fetchImpl = (...a) => fetch(...a), now = () => Date.now(),
    twitchClient = { id: process.env.TWITCH_CLIENT_ID, secret: process.env.TWITCH_CLIENT_SECRET },
    kickClient = { id: process.env.KICK_BOT_CLIENT_ID || process.env.KICK_CLIENT_ID, secret: process.env.KICK_BOT_CLIENT_SECRET || process.env.KICK_CLIENT_SECRET },
    kickSignIn = null, logger = null, echoes = selfEchoes, onChange = null } = {}) {
    if (!/^[a-z0-9_]{1,30}$/.test(prefix)) throw new Error('bad table prefix');
    const T = `\`${prefix}bot_accounts\``;
    const C = `\`${prefix}channels\``;
    const q = async (sql, params = []) => (await db.query(sql, params))[0];
    const enc = (s) => (s == null || !encryption ? null : JSON.stringify(encryption.encrypt(String(s))));
    const dec = (s) => { if (s == null || !encryption) return null; try { return encryption.decrypt(JSON.parse(s)); } catch { return null; } };
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotOwnBot] ${msg}`, meta); } catch { /* ignore */ } };
    const own = new Set();                 // 'platform:userId'
    const selfOnly = new Set();            // the subset linked only as a channel's own account (reply as the streamer)
    // Rows that are one of the profile's own Kick channels: they post with that channel's Kick sign-in, whatever the row holds.
    const kickSelfRows = new Set();        // 'profileId:botUserId'
    const changed = () => { try { onChange?.(); } catch { /* other processes catch up within a minute */ } };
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
        // Self links: the bot account is the profile's own channel account. Counted per row, so an account that is someone
        // else's separate bot as well stays ignored everywhere (as before). Best effort: on failure every link counts as a bot.
        const selfCount = new Map();
        const kickSelf = new Set();
        try {
            for (const r of await q(`SELECT b.platform, b.bot_user_id, b.profile_id FROM ${T} b JOIN ${C} c
                ON c.profile_id = b.profile_id AND c.platform = b.platform AND c.platform_user_id = b.bot_user_id`)) {
                const k = `${r.platform}:${r.bot_user_id}`;
                selfCount.set(k, (selfCount.get(k) || 0) + 1);
                if (r.platform === 'kick') kickSelf.add(`${r.profile_id}:${r.bot_user_id}`);
            }
        } catch { /* no self links known */ }
        const total = new Map();
        for (const r of rows) { const k = `${r.platform}:${r.bot_user_id}`; total.set(k, (total.get(k) || 0) + 1); }
        own.clear(); selfOnly.clear(); kickSelfRows.clear();
        for (const id of kickSelf) kickSelfRows.add(id);
        for (const [k, n] of total) {
            own.add(k);
            if ((selfCount.get(k) || 0) >= n) selfOnly.add(k);
        }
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

    /** The channel's Kick sign-in for its own account: { token } or { error }. It is mended on Connections, so the row never counts as broken. */
    async function channelToken(row) {
        const s = kickSignIn ? await kickSignIn(String(row.bot_user_id)).catch(() => null) : null;
        const problem = kickBotProblem(s, 'chat:write');
        if (problem) return { error: problem.message };
        // Never post as anybody else: the sign-in has to be this very account's.
        if (s.accountId != null && String(s.accountId) !== String(row.bot_user_id)) return { error: 'the Kick sign-in on Connections belongs to another account' };
        return { token: s.token };
    }

    /** One send with the own bot. → { ok, messageId } or { ok: false, error, broken } */
    async function sendOwn(row, channelId, text, replyTo = null) {
        const viaChannel = row.platform === 'kick' && (!row.access_token || kickSelfRows.has(`${row.profile_id}:${row.bot_user_id}`));
        let token;
        if (viaChannel) {
            const t = await channelToken(row);
            if (t.error) return { ok: false, error: t.error, broken: false };
            token = t.token;
        } else {
            try { token = await tokenOf(row); } catch (err) { return { ok: false, error: err.message, broken: err.code === 'needs_reauth' }; }
        }
        let res = await post(row, token, channelId, text, replyTo);
        if (res.status === 401 && viaChannel) return { ok: false, error: kickBotRejectedMessage(), broken: false };
        if (res.status === 401) {
            try { token = await tokenOf(row, true); } catch (err) { return { ok: false, error: err.message, broken: err.code === 'needs_reauth' }; }
            res = await post(row, token, channelId, text, replyTo);
        }
        let body = null;
        try { body = await res.json(); } catch { body = null; }
        const name = row.platform === 'twitch' ? 'Twitch' : 'Kick';
        if (res.status === 401) return { ok: false, error: `${name} refused the bot account's sign-in; link it again`, broken: true };
        if (res.status === 403) return { ok: false, error: `${name} does not let the bot account post here (is it banned or blocked in this channel?)`, broken: !viaChannel };
        if (!res.ok) return { ok: false, error: `${name} answered HTTP ${res.status}${body?.message ? `: ${String(body.message).slice(0, 150)}` : ''}`, broken: false };
        const d = Array.isArray(body?.data) ? body.data[0] : body?.data;
        if (d && d.is_sent === false) return { ok: false, error: `${name} did not send it${d.drop_reason?.message ? `: ${String(d.drop_reason.message).slice(0, 150)}` : ''}`, broken: false };
        // Twitch: data[0].message_id. Kick: data.message_id (its docs also show a bare { message_id }).
        const mid = d?.message_id ?? body?.message_id ?? null;
        return { ok: true, messageId: mid != null && /^[A-Za-z0-9-]{1,64}$/.test(String(mid)) ? String(mid) : null };
    }

    return {
        load, ready, TWITCH_BOT_SCOPES, KICK_BOT_SCOPES,
        isOwnBot(platform, userId, line = null) {
            if (userId == null) return false;
            const id = String(userId);
            if (line && echoes) {
                try {
                    if (echoes.isEcho({ platform, userId: id, channelId: line.channelId ?? null, messageId: line.messageId || null, text: line.text ?? '',
                        sourceMessageId: line.sourceMessageId || null, sourceChannelId: line.sourceChannelId || null })) return true;
                } catch { /* the guard is best effort */ }
            }
            const k = `${platform}:${id}`;
            return own.has(k) && !selfOnly.has(k);   // a self link: the streamer's own lines are not ignored, only the echoes above
        },
        /** True when this account is linked only as a channel's own account (reply as the streamer). */
        isSelf(platform, userId) { return userId != null && selfOnly.has(`${platform}:${userId}`); },

        /** self: the caller checked that userId is the profile's own channel account on this platform. Kick, self: no tokens (see above). */
        async link(profileId, platform, { userId, login, accessToken, refreshToken = null, expiresAt = null, scopes = '', self = false }) {
            if (!['twitch', 'kick'].includes(platform)) throw new Error('bad platform');
            await q(`INSERT INTO ${T} (profile_id, platform, bot_user_id, bot_login, access_token, refresh_token, expires_at, scopes, status, last_error)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL)
                     ON DUPLICATE KEY UPDATE bot_user_id = VALUES(bot_user_id), bot_login = VALUES(bot_login), access_token = VALUES(access_token),
                       refresh_token = VALUES(refresh_token), expires_at = VALUES(expires_at), scopes = VALUES(scopes), status = 'active', last_error = NULL, linked_at = CURRENT_TIMESTAMP`,
                [profileId, platform, String(userId), String(login || '').slice(0, 64), enc(accessToken), enc(refreshToken), expiresAt, String(scopes || '').slice(0, 500)]);
            // Self-ness is derived from the table (load), never stored, so linking the account before or after its channel does
            // not matter. The caller's own comparison is only the fallback when the lists cannot be read.
            forgetChannels();
            try { await load(); } catch {
                own.add(`${platform}:${userId}`);
                if (self) selfOnly.add(`${platform}:${userId}`); else selfOnly.delete(`${platform}:${userId}`);
            }
            changed();
        },
        async view(profileId) {
            const out = { twitch: null, kick: null };
            if (!(await ready())) return { ...out, unavailable: true };
            await load().catch(() => {});   // fresh self / shared state (a link elsewhere can change it)
            let chans = [];
            try { chans = await q(`SELECT platform, platform_user_id, login FROM ${C} WHERE profile_id = ?`, [profileId]); } catch { chans = []; }
            for (const r of await q(`SELECT platform, bot_user_id, bot_login, status, last_error, last_used_at, linked_at FROM ${T} WHERE profile_id = ?`, [profileId])) {
                const k = `${r.platform}:${r.bot_user_id}`;
                const mine = chans.filter((c) => c.platform === r.platform);
                const isChannel = mine.some((c) => String(c.platform_user_id) === String(r.bot_user_id));
                out[r.platform] = { login: r.bot_login, userId: String(r.bot_user_id), status: r.status, error: r.last_error || null,
                    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null, linkedAt: r.linked_at ? new Date(r.linked_at).toISOString() : null,
                    self: isChannel && selfOnly.has(k), shared: isChannel && !selfOnly.has(k),
                    otherChannels: isChannel ? mine.filter((c) => String(c.platform_user_id) !== String(r.bot_user_id)).map((c) => String(c.login || c.platform_user_id)) : [] };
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
            changed();
            return r.affectedRows > 0;
        },
        /** The channel was unlinked: drop a self link to it (it would otherwise count as a separate bot and hide the streamer's chat). */
        async unlinkSelf(profileId, platform, channelId) {
            if (!(await ready())) return false;
            const r = await q(`DELETE FROM ${T} WHERE profile_id = ? AND platform = ? AND bot_user_id = ?`, [profileId, platform, String(channelId)]);
            if (!r.affectedRows) return false;
            forgetChannels();
            await load().catch(() => {});
            changed();
            return true;
        },
        async deleteProfile(profileId) {
            if (!(await ready())) return 0;
            const r = await q(`DELETE FROM ${T} WHERE profile_id = ?`, [profileId]);
            forgetChannels();
            changed();
            return r.affectedRows;
        },

        async send({ platform, channelId, text, fallback = null, replyTo = null, echo = true }) {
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
            // Note the echo BEFORE the HTTP call (it can come back before the answer does). Every own-bot send, not only a self send
            // into its own channel: a self-linked account also posts into the profile's other channels, where its account is not
            // that channel's, and a separate bot's lines are ignored anyway. echo: false is the streamer typing (the Live page box).
            const self = String(row.bot_user_id) === String(channelId);
            let ref = null;
            if (echoes && echo !== false) { try { ref = echoes.expect(platform, String(channelId), String(row.bot_user_id), msg); } catch { ref = null; } }
            let r;
            try { r = await sendOwn(row, channelId, msg, parent); } catch (err) { r = { ok: false, error: `the bot account could not send: ${String(err?.message || '').slice(0, 120)}`, broken: false }; }
            if (ref) { try { if (r.ok) echoes.sent(ref, platform, r.messageId || null); else echoes.cancel(ref); } catch { /* best effort */ } }
            if (r.ok) {
                if (row.status !== 'active' || row.last_error) await setStatus(row, 'active', null);
                q(`UPDATE ${T} SET last_used_at = CURRENT_TIMESTAMP WHERE id = ?`, [row.id]).catch(() => {});
                return { ok: true, via: 'own', ...(self ? { self: true } : {}), ...(r.messageId ? { messageId: r.messageId } : {}) };
            }
            await setStatus(row, r.broken ? 'needs_reauth' : 'active', r.error);
            log('info', 'own bot send failed; the shared bot sends instead', { platform, broken: !!r.broken });
            return viaShared(r.error);
        },
        _own: own, _selfOnly: selfOnly, _forget: forgetChannels,
    };
}

// A link or unlink in one process (the sign-in callbacks run in cf-dashboard) reloads the account lists in the others (the bot
// process reads chat), so a new self link is not ignored and a new bot account is, without waiting for the minute's reload.
const RELOAD = 'core/stream-bot/channel-basics/bot-accounts.js#reload';
let instance = null;
const reloadListeners = new Set();
/** fn() after the account lists changed here or in another process (the AI helper forgets its cached names). */
export function onBotAccountsReload(fn) { reloadListeners.add(fn); return () => reloadListeners.delete(fn); }
function notifyReload() { for (const fn of reloadListeners) { try { fn(); } catch { /* listeners are best effort */ } } }
function reloadHere() {
    if (!instance) { notifyReload(); return Promise.resolve(); }
    return instance.then((b) => { b._forget(); return b.load(); }).catch(() => {}).then(notifyReload);
}
registerInvalidator(RELOAD, () => { reloadHere(); });
/** A channel was linked or unlinked (store.js): self-ness is derived from both tables, so every process reloads. */
export function reloadBotAccounts() { const p = reloadHere(); publishInvalidate(RELOAD, []); return p; }
export function getBotAccounts() {
    if (instance) return instance;
    instance = (async () => {
        const [{ default: pool }, { default: encryption }, { default: logger }] = await Promise.all([
            import('../../../utils/db.js'), import('../../../utils/encryption.js'), import('../../../utils/logger.js')]);
        const b = createBotAccounts({ db: pool, encryption, logger, kickSignIn: async (id) => (await import('../../../services/certifried-bot/defender/channel-tokens.js')).resolveChannel(id), onChange: () => { notifyReload(); publishInvalidate(RELOAD, []); } });
        await b.load().catch(() => {});
        return b;
    })().catch((err) => { instance = null; throw err; });
    return instance;
}

/**
 * Synchronous loop guard for chat receivers: true = ignore this line. Pass the line ({ channelId, messageId, text }) so a self link
 * (the channel's own account) drops only the echoes of CertiFried's sends. Before getBotAccounts() has loaded only echoes are known.
 */
let loaded = null;
export function isOwnBotSync(platform, userId, line = null) {
    if (loaded) return !!loaded.isOwnBot(platform, userId, line);
    if (!line || userId == null) return false;
    try {
        return selfEchoes.isEcho({ platform, userId: String(userId), channelId: line.channelId ?? null, messageId: line.messageId || null, text: line.text ?? '',
            sourceMessageId: line.sourceMessageId || null, sourceChannelId: line.sourceChannelId || null });
    } catch { return false; }
}
export async function primeBotAccounts() { loaded = await getBotAccounts(); return loaded; }
/** Synchronous: is this account linked only as its channel's own account (reply as the streamer)? False until loaded. */
export function isSelfLinkedSync(platform, userId) { return !!loaded?.isSelf?.(platform, userId); }
/** Tests: use this instance as the process-wide one (null to forget it). */
export function _setBotAccountsForTests(b) { loaded = b; instance = b ? Promise.resolve(b) : null; }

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

export { echoLine };
export default { createBotAccounts, getBotAccounts, isOwnBotSync, primeBotAccounts, ownBotReply, reloadBotAccounts, onBotAccountsReload, TWITCH_BOT_SCOPES, KICK_BOT_SCOPES };
