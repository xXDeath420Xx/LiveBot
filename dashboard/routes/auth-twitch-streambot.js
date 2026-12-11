/**
 * The opt-in "Stream bot" Twitch grant (docs/superpowers/specs/2026-11-19-stream-bot-design.md §2.1).
 *
 *   GET  /auth/twitch/streambot             start (signed in): Twitch consent with STREAM_BOT_SCOPES, force_verify
 *   GET  /auth/twitch/streambot/callback    exchange the code, check the token, store it encrypted per CertiFried
 *                                           user (stream_bot_twitch_grants), link the channel, create EventSub subs
 *   POST /auth/twitch/streambot/disconnect  revoke at Twitch and forget the grant (CSRF-protected)
 *   GET  /auth/twitch/streambot/bot         wave A: sign in the streamer's OWN bot account (user:bot, user:read:chat, user:write:chat).
 *                                           It comes back to the same callback (no new redirect URL on the Twitch app); the session
 *                                           flag streamBotOwnBotState tells the two apart (core/stream-bot/channel-basics/bot-accounts.js).
 *                                           The channel's own account is accepted too (owner-approved 2026-12-10): replies then post
 *                                           as the streamer, and only CertiFried's echoes are ignored (channel-basics/self-echo.js).
 *
 * Owner rule (2026-11-19, the follows part lifted 2026-11-23): this grant asks for user:read:follows and the Bits and
 * subscription scopes; the callback still refuses a token that carries a FORBIDDEN_SCOPES one (core/stream-bot/scopes.js:
 * analytics, user subscriptions, e-mail). Unlike the server analytics and write grants this one is not
 * bound to a Discord server. Redirect URL registered on the Twitch app:
 *   https://certifriedmultitool.com/auth/twitch/streambot/callback
 */
import express from 'express';
import axios from 'axios';
import crypto from 'crypto';
import logger from '../../utils/logger.js';
import { STREAM_BOT_SCOPES, FORBIDDEN_SCOPES } from '../../core/stream-bot/scopes.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { TWITCH_BOT_SCOPES, getBotAccounts } from '../../core/stream-bot/channel-basics/bot-accounts.js';
import { ensureTwitchChatChannel } from '../../services/certifried-bot/chat-channels.js';
import { forgetUnlinkedChatChannel } from '../../core/stream-bot/unlinked-chat-channels.js';

const router = express.Router();
const LOG = '[StreamBotGrant]';
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
export const REDIRECT_URI = `${DASHBOARD_URL}/auth/twitch/streambot/callback`;
const BACK = '/stream/bot/connections';

function signedIn(req, res, next) {
    if (req.isAuthenticated?.() && req.user?.id) return next();
    return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(BACK));
}

const BOT_BACK = '/studio/web/commands';
/** Back to Studio Web Commands with one result code (views/studio-web-commands.ejs explains them; not the Connections page's codes). */
const botBack = (kind, code) => `${BOT_BACK}?${new URLSearchParams({ [kind]: code })}`;

/**
 * Wave A: the callback for the streamer's own bot account. Same token checks as the grant; stored encrypted, never logged.
 * Exported for tests (http: axios-shaped post/get, getSb, bots); the route below calls it with the real ones.
 */
export async function ownBotCallback(req, res, { http = axios, getSb = getStreamBot, bots: botsIn = null } = {}) {
    delete req.session.streamBotOwnBotState;
    if (req.query.error || !req.query.code) return res.redirect(botBack('error', 'twitch_bot_declined'));
    try {
        const tok = await http.post('https://id.twitch.tv/oauth2/token', null, {
            params: { client_id: process.env.TWITCH_CLIENT_ID, client_secret: process.env.TWITCH_CLIENT_SECRET, code: String(req.query.code), grant_type: 'authorization_code', redirect_uri: REDIRECT_URI },
            timeout: 15000,
        });
        const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = tok.data || {};
        const v = await http.get('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${accessToken}` }, timeout: 15000 });
        const scopes = Array.isArray(v.data?.scopes) ? v.data.scopes : [];
        const revoke = () => http.post('https://id.twitch.tv/oauth2/revoke', null, { params: { client_id: process.env.TWITCH_CLIENT_ID, token: accessToken }, timeout: 15000 }).catch(() => {});
        if (scopes.some((x) => FORBIDDEN_SCOPES.includes(x))) { await revoke(); return res.redirect(botBack('error', 'twitch_scopes')); }
        const botId = String(v.data?.user_id || '');
        const login = String(v.data?.login || '').toLowerCase();
        if (!/^\d+$/.test(botId)) throw new Error('validate returned no user id');
        const sb = await getSb();
        const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
        // The channel's own account is allowed (reply as the streamer): CertiFried's posts then come from the streamer, and the
        // loop guard ignores only the echoes of what it sent, not the streamer's own chat (bot-accounts.js isOwnBot, self-echo.js).
        const self = (await sb.store.listChannels(profile.id)).some((c) => c.platform === 'twitch' && String(c.platform_user_id) === botId);
        const bots = botsIn || await getBotAccounts();
        await bots.link(profile.id, 'twitch', { userId: botId, login, accessToken, refreshToken: refreshToken || null,
            expiresAt: expiresIn ? new Date(Date.now() + Number(expiresIn) * 1000) : null, scopes: scopes.join(' '), self });
        logger.info(`${LOG} own bot account linked`, { userId: req.user.id, scopes: scopes.length, self });
        return res.redirect(botBack('ok', self ? 'twitch_self' : 'twitch_bot'));
    } catch (err) {
        logger.error(`${LOG} own bot callback failed`, { userId: req.user.id, error: err.response?.status || err.message });
        return res.redirect(botBack('error', 'twitch_bot_failed'));
    }
}

router.get('/auth/twitch/streambot/callback', signedIn, async (req, res) => {
    // Wave A: the own bot account sign-in shares this registered callback (state set by /auth/twitch/streambot/bot).
    if (req.session.streamBotOwnBotState && req.query.state && req.query.state === req.session.streamBotOwnBotState) return ownBotCallback(req, res);
    const expected = req.session.streamBotTwitchState;
    delete req.session.streamBotTwitchState;
    if (req.query.error) {
        logger.info(`${LOG} consent declined`, { userId: req.user.id, error: String(req.query.error).slice(0, 60) });
        return res.redirect(`${BACK}?error=twitch_declined`);
    }
    if (!expected || !req.query.state || req.query.state !== expected || !req.query.code) {
        logger.warn(`${LOG} state check failed`, { userId: req.user.id, hasCode: !!req.query.code, hasState: !!expected });
        return res.redirect(`${BACK}?error=twitch_state`);
    }
    try {
        const tok = await axios.post('https://id.twitch.tv/oauth2/token', null, {
            params: { client_id: process.env.TWITCH_CLIENT_ID, client_secret: process.env.TWITCH_CLIENT_SECRET, code: String(req.query.code), grant_type: 'authorization_code', redirect_uri: REDIRECT_URI },
            timeout: 15000,
        });
        const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = tok.data || {};
        const v = await axios.get('https://id.twitch.tv/oauth2/validate', { headers: { Authorization: `OAuth ${accessToken}` }, timeout: 15000 });
        const scopes = Array.isArray(v.data?.scopes) ? v.data.scopes : [];
        if (scopes.some((s) => FORBIDDEN_SCOPES.includes(s))) {
            // Cannot happen with our consent URL; refuse rather than store a token the owner's rule forbids.
            await axios.post('https://id.twitch.tv/oauth2/revoke', null, { params: { client_id: process.env.TWITCH_CLIENT_ID, token: accessToken }, timeout: 15000 }).catch(() => {});
            logger.warn(`${LOG} token carried a forbidden scope; revoked`, { userId: req.user.id });
            return res.redirect(`${BACK}?error=twitch_scopes`);
        }
        const twitchUserId = String(v.data?.user_id || '');
        const login = String(v.data?.login || '').toLowerCase();
        if (!/^\d+$/.test(twitchUserId)) throw new Error('validate returned no user id');

        const sb = await getStreamBot();
        const profile = await sb.store.ensureProfile(req.user.id, req.user.global_name || req.user.username || null);
        await sb.store.saveTwitchGrant(profile.id, {
            twitchUserId, twitchLogin: login, accessToken, refreshToken: refreshToken || null,
            expiresAt: expiresIn ? new Date(Date.now() + Number(expiresIn) * 1000) : null, scopes: scopes.join(' '),
        });
        const linked = await sb.store.linkChannel(profile.id, { platform: 'twitch', platformUserId: twitchUserId, login, displayName: login, verifiedVia: 'stream_bot_grant' });
        sb.ingest.invalidate(profile.id);
        sb.io.invalidate(profile.id);
        logger.info(`${LOG} granted`, { userId: req.user.id, twitchUserId, scopes: scopes.length, linked: linked.ok });

        // EventSub subscriptions for everything the new scopes unlock (reconcile would catch up within 30 minutes).
        import('../../core/twitch-eventsub-manager.js')
            .then((m) => m.subscribeBroadcaster(twitchUserId, login))
            .catch((err) => logger.warn(`${LOG} subscribe after grant failed`, { error: err.message }));

        // Owner decision 2026-12-09: the channel gets CertiFried's chat bot (tokes_channels), every ready-made command off until
        // the streamer turns it on (services/certifried-bot/chat-channels.js). Best-effort: it never throws or blocks this redirect.
        // Linked again: off the profile's list of unlinked channels (core/stream-bot/unlinked-chat-channels.js), and a row that unlink
        // switched off comes back on (reEnable). Neither throws.
        if (linked.ok) {
            const wasUnlinked = await forgetUnlinkedChatChannel(sb.store, profile.id, { platform: 'twitch', channelId: twitchUserId }, { log: logger });
            await ensureTwitchChatChannel({ twitchUserId, login, displayName: login }, { reEnable: wasUnlinked });
        }

        return res.redirect(`${BACK}?ok=twitch_grant${linked.ok ? '' : '&warn=channel_taken'}`);
    } catch (err) {
        logger.error(`${LOG} callback failed`, { userId: req.user.id, error: err.response?.status || err.message });
        return res.redirect(`${BACK}?error=twitch_failed`);
    }
});

router.get('/auth/twitch/streambot', signedIn, (req, res) => {
    const state = crypto.randomBytes(16).toString('hex');
    req.session.streamBotTwitchState = state;
    const params = new URLSearchParams({
        client_id: process.env.TWITCH_CLIENT_ID || '', redirect_uri: REDIRECT_URI, response_type: 'code',
        scope: STREAM_BOT_SCOPES.join(' '), state, force_verify: 'true',
    });
    res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

router.get('/auth/twitch/streambot/bot', signedIn, (req, res) => {
    const state = crypto.randomBytes(16).toString('hex');
    req.session.streamBotOwnBotState = state;
    const params = new URLSearchParams({
        client_id: process.env.TWITCH_CLIENT_ID || '', redirect_uri: REDIRECT_URI, response_type: 'code',
        scope: TWITCH_BOT_SCOPES.join(' '), state, force_verify: 'true',
    });
    res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

router.post('/auth/twitch/streambot/disconnect', signedIn, async (req, res) => {
    try {
        const sb = await getStreamBot();
        const profile = await sb.store.getProfileByOwner(req.user.id);
        if (profile) {
            const token = await sb.store.getTwitchGrantToken(profile.id);
            if (token) {
                await axios.post('https://id.twitch.tv/oauth2/revoke', null, { params: { client_id: process.env.TWITCH_CLIENT_ID, token }, timeout: 15000 }).catch(() => {});
            }
            await sb.store.deleteTwitchGrant(profile.id);
            sb.ingest.invalidate(profile.id);
            sb.io.invalidate(profile.id);
        }
        if (req.accepts(['json', 'html']) === 'json') return res.json({ ok: true });
        return res.redirect(`${BACK}?ok=twitch_grant_removed`);
    } catch (err) {
        logger.error(`${LOG} disconnect failed`, { userId: req.user.id, error: err.message });
        if (req.accepts(['json', 'html']) === 'json') return res.status(500).json({ error: 'Could not remove the grant' });
        return res.redirect(`${BACK}?error=twitch_failed`);
    }
});

export default router;
