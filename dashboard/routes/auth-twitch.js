import express from 'express';
import crypto from 'crypto';
import pool from '../../utils/db.js';
import fetch from 'node-fetch';
import logger from '../../utils/logger.js';
import { completeTwitchLink } from './link-twitch.js';

const router = express.Router();

const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;
const BASE_URL = (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
const REDIRECT_URI = `${BASE_URL}/auth/twitch/callback`;

// Allowed paths for returnTo redirect (prevents open redirect attacks)
const ALLOWED_RETURN_PATHS = ['/my-schedules', '/schedule', '/dashboard', '/manage'];
const DEFAULT_RETURN_PATH = '/my-schedules';

/**
 * Validate and sanitize returnTo parameter to prevent open redirect attacks
 * Uses URL API for proper parsing to avoid bypass via URL encoding tricks
 * @param {string} returnTo - The return URL from query parameter
 * @returns {string} Safe return path or default
 */
function sanitizeReturnTo(returnTo) {
    if (!returnTo || typeof returnTo !== 'string') {
        return DEFAULT_RETURN_PATH;
    }

    try {
        // Use URL API to parse the path - base URL ensures we catch absolute URL tricks
        const dummyBase = 'http://localhost';
        const parsed = new URL(returnTo, dummyBase);

        // If the parsed URL has a different origin, it's an absolute URL (open redirect attempt)
        if (parsed.origin !== dummyBase) {
            logger.warn('[Twitch Auth] Blocked absolute URL redirect attempt', { returnTo });
            return DEFAULT_RETURN_PATH;
        }

        // Get normalized pathname (URL API handles encoding normalization)
        const normalizedPath = parsed.pathname;

        // Check against allowed paths
        const isAllowed = ALLOWED_RETURN_PATHS.some(allowed =>
            normalizedPath === allowed || normalizedPath.startsWith(allowed + '/')
        );

        if (!isAllowed) {
            logger.warn('[Twitch Auth] Blocked disallowed return path', {
                returnTo,
                normalizedPath
            });
            return DEFAULT_RETURN_PATH;
        }

        // Return the normalized path with any query string (but not hash)
        // This ensures consistent behavior regardless of input encoding
        return normalizedPath + parsed.search;

    } catch (error) {
        // URL parsing failed - malformed input
        logger.warn('[Twitch Auth] Failed to parse returnTo URL', {
            returnTo,
            error: error.message
        });
        return DEFAULT_RETURN_PATH;
    }
}

// Twitch OAuth login - redirects to Twitch
/** Constant-time compare of the OAuth state. */
export function stateMatches(given, expected) {
    if (typeof given !== 'string' || typeof expected !== 'string') return false;
    const a = Buffer.from(given), b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

router.get('/auth/twitch', (req, res) => {
    // Sanitize returnTo to prevent open redirect attacks
    const returnTo = sanitizeReturnTo(req.query.returnTo);

    // Store validated return URL in session
    if (req.session) {
        req.session.twitchReturnTo = returnTo;
        // Starting a schedule login cancels any half-finished member link, so an abandoned link
        // cannot leave a stale flag behind and divert this callback into the wrong flow.
        delete req.session.twitchLinkFlow;
    }
    // OAuth state (audit 2026-11-22 S4): the callback refuses a code that does not come back with it.
    const state = crypto.randomBytes(24).toString('base64url');
    if (req.session) req.session.twitchLoginState = state;

    const params = new URLSearchParams({
        client_id: TWITCH_CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        // Identity only: Get Users needs no scope; the e-mail is not requested or stored (privacy 2026-11-22).
        scope: '',
        force_verify: 'false',
        state
    });

    res.redirect(`https://id.twitch.tv/oauth2/authorize?${params}`);
});

// Twitch OAuth callback
router.get('/auth/twitch/callback', async (req, res) => {
    const { code, error } = req.query;

    // The member "Link My Twitch" flow borrows this callback, because it is the URI registered on
    // the Twitch app. If that flow is the one in flight, hand it straight back — otherwise its code
    // would be exchanged here as a schedule login and the user would land on /schedule.
    if (req.session?.twitchLinkFlow) {
        return completeTwitchLink(req, res);
    }

    if (error) {
        logger.error('[Twitch Auth] OAuth error', { error });
        return res.redirect('/schedule?error=twitch_auth_failed');
    }

    if (!code) {
        return res.redirect('/schedule?error=no_code');
    }

    const expectedState = req.session?.twitchLoginState;
    if (req.session) delete req.session.twitchLoginState;
    if (!expectedState || !stateMatches(req.query.state, expectedState)) {
        logger.warn('[Twitch Auth] Login callback with a missing or wrong state; refused');
        return res.redirect('/schedule?error=twitch_auth_failed');
    }

    try {
        // Exchange code for access token
        const tokenResponse = await fetch('https://id.twitch.tv/oauth2/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                client_id: TWITCH_CLIENT_ID,
                client_secret: TWITCH_CLIENT_SECRET,
                code,
                grant_type: 'authorization_code',
                redirect_uri: REDIRECT_URI
            })
        });

        const tokenData = await tokenResponse.json();

        if (!tokenData.access_token) {
            logger.error('[Twitch Auth] Failed to get access token', { error: JSON.stringify(tokenData) });
            return res.redirect('/schedule?error=token_failed');
        }

        // Get user info from Twitch
        const userResponse = await fetch('https://api.twitch.tv/helix/users', {
            headers: {
                'Authorization': `Bearer ${tokenData.access_token}`,
                'Client-Id': TWITCH_CLIENT_ID
            }
        });

        const userData = await userResponse.json();

        if (!userData.data || !userData.data[0]) {
            logger.error('[Twitch Auth] Failed to get user data', { error: JSON.stringify(userData) });
            return res.redirect('/schedule?error=user_data_failed');
        }

        const twitchUser = userData.data[0];

        // The schedule pages need only who signed in (H-759): the Twitch tokens are not stored and expire unused
        // (not revoked: the same Twitch app holds this user's other CertiFried grants). Rows saved before this
        // keep their old token columns until the owner clears them (docs/feature-health-register.md H-759).

        // Upsert user in database (identity only)
        const [existingUsers] = await pool.execute(
            'SELECT id FROM schedule_users WHERE twitch_id = ?',
            [twitchUser.id]
        );

        let userId;
        if (existingUsers.length > 0) {
            // Update existing user
            await pool.execute(
                `UPDATE schedule_users SET
                    twitch_login = ?,
                    twitch_display_name = ?,
                    twitch_email = NULL,
                    twitch_avatar = ?,
                    last_login = NOW()
                WHERE twitch_id = ?`,
                [
                    twitchUser.login,
                    twitchUser.display_name,
                    twitchUser.profile_image_url,
                    twitchUser.id
                ]
            );
            userId = existingUsers[0].id;
        } else {
            // Create new user
            const [result] = await pool.execute(
                `INSERT INTO schedule_users
                    (twitch_id, twitch_login, twitch_display_name, twitch_avatar)
                VALUES (?, ?, ?, ?)`,
                [
                    twitchUser.id,
                    twitchUser.login,
                    twitchUser.display_name,
                    twitchUser.profile_image_url
                ]
            );
            userId = result.insertId;
        }

        // Set session
        req.session.twitchUser = {
            id: userId,
            twitch_id: twitchUser.id,
            login: twitchUser.login,
            display_name: twitchUser.display_name,
            avatar: twitchUser.profile_image_url
        };

        // Redirect to return URL or my-schedules (sanitize again as defense-in-depth)
        const returnTo = sanitizeReturnTo(req.session.twitchReturnTo);
        delete req.session.twitchReturnTo;

        res.redirect(returnTo);

    } catch (error) {
        logger.error('[Twitch Auth] Error', { error: error.message });
        res.redirect('/schedule?error=auth_error');
    }
});

// Logout
router.get('/auth/twitch/logout', (req, res) => {
    if (req.session) {
        delete req.session.twitchUser;
    }
    res.redirect('/schedule');
});

// Middleware to check Twitch auth
export function requireTwitchAuth(req, res, next) {
    if (!req.session?.twitchUser) {
        return res.redirect(`/auth/twitch?returnTo=${encodeURIComponent(req.originalUrl)}`);
    }
    next();
}

// API to get current Twitch user
router.get('/api/twitch/me', (req, res) => {
    if (req.session?.twitchUser) {
        res.json({ user: req.session.twitchUser });
    } else {
        res.json({ user: null });
    }
});

// The old link address, in messages the bot sent before 29 December 2026. Its own Twitch callback was not one Twitch
// accepts, so nobody ever got through; routes/link-twitch.js is the one place to link.
router.get('/auth/twitch/link', (req, res) => res.redirect('/link/twitch'));

export default router;
