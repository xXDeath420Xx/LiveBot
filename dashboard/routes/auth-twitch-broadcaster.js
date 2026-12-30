import express from 'express';
import axios from 'axios';
import crypto from 'crypto';
import pool from '../../utils/db.js';
import encryption from '../../utils/encryption.js';
import logger from '../../utils/logger.js';
import { isSuperAdmin } from '../../utils/constants.js';
import { managerAccess } from '../middleware/auth.js';
import { askableServer } from '../services/guild-access.js';
import { pauseRoleSync, refuseSyncedRoles } from '../../jobs/twitch-role-sync-scheduler.js';
import { subscribeBroadcaster } from '../../core/twitch-eventsub-manager.js';
import { runBackfill } from '../../core/twitch-backfill.js';

const router = express.Router();

const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;
const DASHBOARD_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const REDIRECT_URI = `${DASHBOARD_URL}/auth/twitch/broadcaster/callback`;
// Scope expansion history:
//   2026-10-14 — anti-abuse analytics v1 (view-bot / follow-bot / raid / harassment).
//   2026-10-18 — analytics v2: hype train, goals, ads, charity, polls, predictions, redemptions,
//                shoutouts, chatters (unique-count polling), + no-scope additions for channel.update
//                and existing-scope additions for subscription.message/end, chat.notification,
//                vip.add/remove, moderator.add/remove.
// Each added scope unlocks a corresponding EventSub subscription type in
// core/twitch-eventsub-manager.js — users who connected with an older scope set keep working at
// reduced analytics coverage until they re-OAuth. Dashboard surfaces the upgrade prompt.
const SCOPES = [
    // ─── Role sync + VIP/mod management ────────────────────────────────────────
    'channel:read:vips', 'channel:manage:vips', 'moderation:read',
    // ─── Analytics v1 (anti-abuse) ─────────────────────────────────────────────
    'moderator:read:followers',    // channel.follow v2
    'channel:read:subscriptions',  // channel.subscribe + .gift + .message + .end
    'bits:read',                   // channel.cheer
    'channel:moderate',            // channel.ban + mod action analytics
    'user:read:chat',              // channel.chat.message + .notification + chatter diversity
    'user:bot',                    // required alongside user:read:chat for webhook chat subs
    // ─── Analytics v2 (growth + engagement) ────────────────────────────────────
    'channel:read:hype_train',     // channel.hype_train.{begin,progress,end}
    'channel:read:goals',          // channel.goal.{begin,progress,end}
    'channel:read:ads',            // channel.ad_break.begin
    'channel:read:charity',        // channel.charity_campaign.{donate,progress,start,stop}
    'channel:read:redemptions',    // channel.channel_points_custom_reward_redemption.add
    'channel:read:polls',          // channel.poll.{begin,progress,end}
    'channel:read:predictions',    // channel.prediction.{begin,progress,lock,end}
    'moderator:read:shoutouts',    // channel.shoutout.{create,receive}
    'moderator:read:chatters',     // Helix GET /chat/chatters for unique-chatter polling
    // ─── Analytics v3 (Tier A read-only — wave 369) ────────────────────────────
    'moderator:read:suspicious_users',  // channel.suspicious_user.{message,update}
    'moderator:read:warnings',          // channel.warning.{send,acknowledge}
    'moderator:read:unban_requests',    // channel.unban_request.{create,resolve}
    'moderator:read:automod_settings',  // AutoMod config viewer
    'moderator:read:blocked_terms',     // Blocked words list
    'moderator:read:shield_mode',       // channel.shield_mode.{begin,end}
    'moderator:read:guest_star',        // channel.guest_star_session.{begin,end}
    'channel:read:editors',             // /channels/editors
    // ─── 2026-11-23 scope plan (core/stream-bot/scope-plan.js TWITCH_ADDED.analytics) ───────────────────────
    // With the read scopes above these complete what EventSub channel.moderate v2 needs: every moderator action.
    'moderator:read:moderators',
    'moderator:read:vips',
    'moderator:read:banned_users',
    'moderator:read:chat_messages',
    'moderator:read:chat_settings',
    // user:read:follows is not asked for here: since 2026-11-23 only the Stream bot grant asks for it
    // (core/stream-bot/scopes.js); tests/twitch-scope-rules.test.js keeps it to that one list.
    'user:read:emotes',                // Available emote context (optional, nice-to-have)
].join(' ');

/*
 * Who may connect a Twitch channel to a server: whoever may use its pages (asked live, as they do), and CertiFried's owner. The address
 * only names a server, and role sync gives that server's roles to the moderators and VIPs of the connected channel. The streamer whose
 * channel is connected already may renew the connection without managing the server.
 */
const mayConnect = async (req, guildId) => !!req.user && (isSuperAdmin(req.user.id) || await managerAccess(req, guildId).catch(() => false));

async function connectedChannel(guildId) {
    const [[row]] = await pool.execute('SELECT broadcaster_twitch_id FROM twitch_role_sync_config WHERE guild_id = ?', [guildId]);
    return row?.broadcaster_twitch_id ? String(row.broadcaster_twitch_id) : null;
}

function refuse(req, res, guildId) {
    logger.warn('[TwitchBroadcasterAuth] refused: not a manager of that server', { guildId, by: req.user?.id });
    return res.status(403).render('error', { user: req.user, error: 'Only somebody who manages this server can connect a Twitch channel to it. If you do, try again in a moment.' });
}

/**
 * GET /auth/twitch/broadcaster/callback
 * Handles the OAuth callback from Twitch
 * MUST be registered BEFORE /:guildId to avoid "callback" being matched as a guildId
 */
router.get('/auth/twitch/broadcaster/callback', async (req, res) => {
    logger.info('[TwitchBroadcasterAuth] Callback received', { code: !!req.query.code, state: !!req.query.state, error: req.query.error, hasSession: !!req.session, hasGuildId: !!req.session?.twitchBroadcasterGuildId, hasState: !!req.session?.twitchBroadcasterState });
    const { code, state, error } = req.query;
    const guildId = req.session.twitchBroadcasterGuildId;
    const expectedState = req.session.twitchBroadcasterState;

    // Clean up session
    delete req.session.twitchBroadcasterState;
    delete req.session.twitchBroadcasterGuildId;

    if (error || !code) {
        logger.error('[TwitchBroadcasterAuth] OAuth error:', { error, guildId });
        return res.redirect(`/manage/${guildId}?page=streamers&error=twitch_auth_failed`);
    }

    if (!state || state !== expectedState) {
        logger.error('[TwitchBroadcasterAuth] State mismatch');
        return res.redirect(`/manage/${guildId}?page=streamers&error=twitch_auth_failed`);
    }

    if (!guildId) {
        return res.redirect('/dashboard?error=no_guild');
    }

    try {
        // Exchange code for tokens
        const tokenResponse = await axios.post('https://id.twitch.tv/oauth2/token', null, {
            params: {
                client_id: TWITCH_CLIENT_ID,
                client_secret: TWITCH_CLIENT_SECRET,
                code,
                grant_type: 'authorization_code',
                redirect_uri: REDIRECT_URI
            }
        });

        const { access_token, refresh_token, expires_in, scope } = tokenResponse.data;

        // Get broadcaster info
        const userResponse = await axios.get('https://api.twitch.tv/helix/users', {
            headers: {
                'Client-ID': TWITCH_CLIENT_ID,
                'Authorization': `Bearer ${access_token}`
            }
        });

        const twitchUser = userResponse.data.data[0];
        if (!twitchUser) {
            return res.redirect(`/manage/${guildId}?page=streamers&error=twitch_user_not_found`);
        }
        // Asked again here: this is the step that changes the server's connection.
        const before = await connectedChannel(guildId);
        if (!(await mayConnect(req, guildId)) && before !== String(twitchUser.id)) return refuse(req, res, guildId);

        // Another channel has other moderators and VIPs, and role sync would give them this server's roles at once. When such a role has
        // staff permissions, only somebody who could give it by hand lets that happen; else the channel is connected and the sync waits.
        const { guild } = before && before !== String(twitchUser.id) ? askableServer(guildId) : {};
        const waits = before && before !== String(twitchUser.id) ? (guild ? await refuseSyncedRoles(guild, req.user.id) : 'The bot could not look at this server just now.') : null;
        if (waits) await pauseRoleSync(guildId);

        // Encrypt tokens
        const encryptedToken = JSON.stringify(encryption.encrypt(access_token));
        const encryptedRefresh = refresh_token ? JSON.stringify(encryption.encrypt(refresh_token)) : null;
        const expiresAt = new Date(Date.now() + expires_in * 1000).toISOString().slice(0, 19).replace('T', ' ');

        // Upsert config
        await pool.execute(`
            INSERT INTO twitch_role_sync_config
            (guild_id, broadcaster_twitch_id, broadcaster_twitch_username, broadcaster_token, broadcaster_refresh_token, token_expires_at, token_scopes, enabled)
            VALUES (?, ?, ?, ?, ?, ?, ?, 1)
            ON DUPLICATE KEY UPDATE
                broadcaster_twitch_id = VALUES(broadcaster_twitch_id),
                broadcaster_twitch_username = VALUES(broadcaster_twitch_username),
                broadcaster_token = VALUES(broadcaster_token),
                broadcaster_refresh_token = VALUES(broadcaster_refresh_token),
                token_expires_at = VALUES(token_expires_at),
                token_scopes = VALUES(token_scopes),
                broadcaster_token_status = 'active',
                enabled = 1
        `, [
            guildId,
            twitchUser.id,
            twitchUser.login,
            encryptedToken,
            encryptedRefresh,
            expiresAt,
            Array.isArray(scope) ? scope.join(' ') : scope || SCOPES
        ]);

        logger.info(`[TwitchBroadcasterAuth] Connected broadcaster ${twitchUser.login} (${twitchUser.id}) for guild ${guildId} by ${req.user?.username}`);

        // Fire-and-forget: create EventSub subscriptions for every type this broadcaster's new
        // scopes unlock (chat.message, follow v2, raid, subscribe, cheer, ban, …). Without this,
        // users wait up to 30 min for the next reconcile cron to pick up the new scopes.
        // Errors are logged inside subscribeBroadcaster; we never block the redirect on it.
        subscribeBroadcaster(twitchUser.id, twitchUser.login).catch(err =>
            logger.warn('[TwitchBroadcasterAuth] subscribeBroadcaster post-OAuth failed', {
                err: err.message, broadcaster: twitchUser.login
            }));

        // Fire-and-forget: Helix backfill for state EventSub webhooks can't retroactively emit —
        // follower count, subscriber count, bits leaderboard, active goals, current charity,
        // recent polls/predictions, VIP/mod rosters, teams, current stream + channel info.
        // Writes to twitch_broadcaster_backfill summary + idempotent inserts into event tables.
        // The analytics page coalesces session-SUM zeros against this summary so a brand-new
        // connection shows real numbers right away. See core/twitch-backfill.js.
        runBackfill({
            broadcasterId: twitchUser.id,
            accessToken: access_token,
            scopes: Array.isArray(scope) ? scope : String(scope || SCOPES).split(/[\s,]+/).filter(Boolean),
            login: twitchUser.login,
        }).catch(err =>
            logger.warn('[TwitchBroadcasterAuth] runBackfill post-OAuth failed', {
                err: err.message, broadcaster: twitchUser.login
            }));

        if (waits) {
            const note = `${twitchUser.login} is connected. Its moderators and VIPs get no roles here yet. ${waits} Somebody who can has to switch "Sync roles" on again.`;
            return res.redirect(`/manage/${guildId}?page=streamers&error=${encodeURIComponent(note)}`);
        }
        res.redirect(`/manage/${guildId}?page=streamers&success=twitch_connected&tab=analytics`);
    } catch (err) {
        logger.error('[TwitchBroadcasterAuth] Error exchanging code:', { error: err.message, guildId });
        res.redirect(`/manage/${guildId}?page=streamers&error=twitch_auth_failed`);
    }
});

/**
 * GET /auth/twitch/broadcaster/:guildId
 * Initiates Twitch OAuth for a broadcaster to connect their channel
 */
router.get('/auth/twitch/broadcaster/:guildId', async (req, res) => {
    if (!req.user) return res.redirect('/auth/discord');
    const { guildId } = req.params;
    if (!/^\d{17,20}$/.test(guildId)) return refuse(req, res, guildId);
    try {
        if (!(await mayConnect(req, guildId)) && !(await connectedChannel(guildId))) return refuse(req, res, guildId);
    } catch (err) {
        logger.error('[TwitchBroadcasterAuth] could not check who may connect', { guildId, error: err.message });
        return res.redirect(`/manage/${guildId}?page=streamers&error=twitch_auth_failed`);
    }

    const state = crypto.randomBytes(16).toString('hex');
    req.session.twitchBroadcasterState = state;
    req.session.twitchBroadcasterGuildId = guildId;

    const params = new URLSearchParams({
        client_id: TWITCH_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: SCOPES,
        state
    });

    res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

export default router;
