// Member-side Twitch link OAuth flow.
//   POST /link/twitch/unlink    — removes the member's own links (every server)
//   GET  /link/twitch           — landing page (must be Discord-authed)
//   GET  /link/twitch/start     — redirects to Twitch OAuth authorize URL
//   GET  /link/twitch/callback  — handles Twitch code, writes community_twitch_links
//                                 for every guild the user shares with any of our bots, and the
//                                 account itself (twitch_oauth_accounts: who it is, no tokens),
//                                 which /creator analytics, /redeems and Discord Linked Roles read.
//
// This populates the same `community_twitch_links` table that
// `jobs/twitch-role-sync-scheduler.js` reads — so the link grants the Discord
// Mod/VIP role on the next sync cycle (15-minute cron, or via Sync Now).

import express from 'express';
import crypto from 'crypto';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { ROLE_LINK_SOURCES, refreshSignIns } from '../../core/streamer-links.js';

const router = express.Router();

const TWITCH_CLIENT_ID     = process.env.TWITCH_CLIENT_ID;
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;
// Same source every other OAuth route uses. This read DASHBOARD_BASE_URL — a name nothing sets — so
// it fell through to a localhost origin. Trailing slash is stripped: DASHBOARD_URL carries one, and
// a doubled slash would not match a registered URI either.
const BASE_URL             = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');

// Deliberately NOT /link/twitch/callback. Twitch only honours redirect URIs registered on the app,
// and this one never was — sending it got the whole authorize request rejected, with the failure
// delivered to the app's registered callback (/auth/twitch/callback), which is why linking dumped
// people on /schedule?error=twitch_auth_failed instead of anywhere near this flow.
//
// So we borrow that already-registered callback. /auth/twitch/callback checks for the session flag
// set below and hands control back here (see completeTwitchLink), which keeps this flow working
// without registering anything new on Twitch. The token exchange must quote the SAME redirect_uri
// that was sent to /authorize, so both use this constant.
const REDIRECT_URI         = `${BASE_URL}/auth/twitch/callback`;

/** The member's own linked Twitch login (signed in here, else the most recent link), or null. */
async function linkedTo(discordUserId) {
    try {
        const [[own]] = await pool.execute('SELECT twitch_username FROM twitch_oauth_accounts WHERE discord_user_id = ?', [discordUserId]);
        if (own) return { login: own.twitch_username, verified: true };
        const [rows] = await pool.execute(
            'SELECT twitch_username, link_source FROM community_twitch_links WHERE discord_user_id = ? ORDER BY last_checked DESC LIMIT 1',
            [discordUserId],
        );
        // verified: counts for Stream XP. forRoles: counts for the roles servers take over from Twitch as well.
        return rows[0] ? {
            login: rows[0].twitch_username, verified: ['oauth', 'admin', 'confirmed', 'presence'].includes(rows[0].link_source), forRoles: ROLE_LINK_SOURCES.includes(rows[0].link_source),
        } : null;
    } catch {
        return null;
    }
}

function ensureDiscordAuthed(req, res, next) {
    if (req.isAuthenticated && req.isAuthenticated() && req.user?.id) return next();
    res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/link/twitch'));
}

router.get('/link/twitch', ensureDiscordAuthed, async (req, res) => {
    res.render('link-twitch', {
        user: req.user,
        already: req.query.success === '1',
        error: req.query.error || null,
        guildCount: typeof req.query.count === 'string' ? parseInt(req.query.count, 10) : null,
        unlinked: req.query.unlinked === '1',
        linked: await linkedTo(req.user.id),
    });
});

router.get('/link/twitch/start', ensureDiscordAuthed, (req, res) => {
    const state = crypto.randomBytes(16).toString('hex');
    req.session.twitchLinkState = state;
    // Tells the shared /auth/twitch/callback that the code coming back belongs to THIS flow, not the
    // schedule login it normally serves. Cleared as soon as it is consumed.
    req.session.twitchLinkFlow = true;
    const params = new URLSearchParams({
        client_id: TWITCH_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: '',  // identity only: no e-mail (privacy 2026-11-22)
        state,
        force_verify: 'true',  // make Twitch always ask, so users can switch accounts
    });
    res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

/**
 * Finish a member Twitch link. Called by /auth/twitch/callback (the registered redirect) once it
 * sees req.session.twitchLinkFlow, and still reachable at /link/twitch/callback if that URI is ever
 * registered on the Twitch app.
 */
export async function completeTwitchLink(req, res) {
    const { code, state, error: oauthError } = req.query;
    delete req.session.twitchLinkFlow;

    // We need the Discord identity to know who we are linking. The flow starts behind
    // ensureDiscordAuthed, so this only trips if the session died mid-OAuth.
    if (!req.isAuthenticated?.() || !req.user?.id) {
        return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/link/twitch'));
    }

    if (oauthError) return res.redirect('/link/twitch?error=' + encodeURIComponent(oauthError));
    if (!code) return res.redirect('/link/twitch?error=no_code');
    if (!state || state !== req.session.twitchLinkState) return res.redirect('/link/twitch?error=state_mismatch');
    delete req.session.twitchLinkState;

    try {
        // Exchange code for token
        const tokenResp = await fetch('https://id.twitch.tv/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: TWITCH_CLIENT_ID,
                client_secret: TWITCH_CLIENT_SECRET,
                code,
                grant_type: 'authorization_code',
                redirect_uri: REDIRECT_URI,
            }),
        });
        const tokenData = await tokenResp.json();
        if (!tokenData.access_token) {
            logger.error('[LinkTwitch] Token exchange failed', { tokenData });
            return res.redirect('/link/twitch?error=token_exchange_failed');
        }

        // Fetch the user's Twitch identity
        const userResp = await fetch('https://api.twitch.tv/helix/users', {
            headers: {
                Authorization: `Bearer ${tokenData.access_token}`,
                'Client-Id': TWITCH_CLIENT_ID,
            },
        });
        const userData = await userResp.json();
        const twitchUser = userData?.data?.[0];
        if (!twitchUser?.id) {
            logger.error('[LinkTwitch] User fetch failed', { userData });
            return res.redirect('/link/twitch?error=user_fetch_failed');
        }

        const discordUserId = req.user.id;
        const twitchUserId  = twitchUser.id;
        const twitchLogin   = twitchUser.login;

        // Whose account it is: the sign-in proves it. Identity only, the token of this sign-in is not kept.
        await pool.execute(
            `INSERT INTO twitch_oauth_accounts (discord_user_id, twitch_user_id, twitch_username, verified_at) VALUES (?, ?, ?, NOW())
             ON DUPLICATE KEY UPDATE twitch_user_id = VALUES(twitch_user_id), twitch_username = VALUES(twitch_username),
                access_token = NULL, refresh_token = NULL, expires_at = NULL, token_status = 'active', verified_at = NOW()`,
            [discordUserId, twitchUserId, twitchLogin]);

        // Find every guild where (a) any of our bots is present, and (b) the
        // authed Discord user is a member. Write a community_twitch_links row
        // for each — one OAuth link covers every shared server.
        const sharedGuildIds = new Set();
        const userGuildIds = new Set((req.user.guilds || []).map(g => g.id));

        // Every bot, the REST clients of bots whose session runs in another process included: this route runs in
        // cf-dashboard, which holds no gateway session, so botManager.clients alone was empty here.
        const bm = global.botManager;
        const allClients = typeof bm?.allClientValues === 'function' ? bm.allClientValues() : [...(bm?.clients?.values?.() || [])];
        for (const botClient of allClients) {
            for (const [, guild] of botClient?.guilds?.cache || []) {
                if (userGuildIds.has(guild.id)) sharedGuildIds.add(guild.id);
            }
        }

        if (sharedGuildIds.size === 0) {
            return res.redirect('/link/twitch?success=1&count=0');
        }

        for (const gid of sharedGuildIds) {
            await pool.execute(
                // 'oauth': the member signed in to this Twitch account themselves (migration 194). Without it the
                // row took the column default 'guess', and a real sign-in read as a name guess.
                `INSERT INTO community_twitch_links (guild_id, discord_user_id, twitch_username, twitch_user_id, link_source, last_checked)
                 VALUES (?, ?, ?, ?, 'oauth', NOW())
                 ON DUPLICATE KEY UPDATE twitch_username = VALUES(twitch_username), twitch_user_id = VALUES(twitch_user_id), link_source = 'oauth', last_checked = NOW()`,
                [gid, discordUserId, twitchLogin, twitchUserId]
            );
        }

        // Their own stream is theirs in every server that follows it.
        await refreshSignIns().catch((err) => logger.warn('[LinkTwitch] streamer links not updated', { error: err.message }));

        logger.info(`[LinkTwitch] Linked Discord ${req.user.username} (${discordUserId}) → Twitch ${twitchLogin} (${twitchUserId}) across ${sharedGuildIds.size} guild(s)`);
        res.redirect(`/link/twitch?success=1&count=${sharedGuildIds.size}`);
    } catch (err) {
        logger.error('[LinkTwitch] callback error:', { error: err.message, stack: err.stack });
        res.redirect('/link/twitch?error=server_error');
    }
}

router.get('/link/twitch/callback', ensureDiscordAuthed, completeTwitchLink);

/*
 * Unlink: removes every Twitch link of the signed-in member (all servers). Stream XP and the Mod/VIP role sync stop
 * counting them from the next check. Their own rows only, never anyone else's.
 */
router.post('/link/twitch/unlink', ensureDiscordAuthed, async (req, res) => {
    try {
        const [r] = await pool.execute('DELETE FROM community_twitch_links WHERE discord_user_id = ?', [req.user.id]);
        await pool.execute('DELETE FROM twitch_oauth_accounts WHERE discord_user_id = ?', [req.user.id]);
        await refreshSignIns().catch((err) => logger.warn('[LinkTwitch] streamer links not updated', { error: err.message }));
        logger.info(`[LinkTwitch] Unlinked Discord ${req.user.id} (${r?.affectedRows ?? 0} row(s))`);
        res.redirect('/link/twitch?unlinked=1');
    } catch (err) {
        logger.error('[LinkTwitch] unlink error:', { error: err.message });
        res.redirect('/link/twitch?error=server_error');
    }
});

export default router;
