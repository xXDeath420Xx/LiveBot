/**
 * CertiFried Studio app: the sign-in server behind its Twitch "Connect Account" button (owner request 2026-12-14).
 *
 * The app is an OBS Studio fork (xXDeath420Xx/certifried-studio-app). OBS's built-in Twitch sign-in
 * (frontend/oauth/TwitchAuth.cpp, OAuth.cpp, dialogs/OAuthLogin.cpp) talks to an auth server at OAUTH_BASE_URL. OBS's own
 * server (auth.obsproject.com) only serves OBS's Twitch app, so the app is built with
 * OAUTH_BASE_URL = https://certifriedmultitool.com/auth/studio-app/ and CertiFried's Twitch client id, and these routes
 * speak the same protocol:
 *
 *   GET  /auth/studio-app/v1/twitch/redirect   the app's sign-in window opens this: 302 to Twitch's consent page.
 *   GET  /auth/studio-app/v1/twitch/callback   Twitch comes back here with ?code=…. The app's window reads the code from this
 *                                              URL (it must start with OAUTH_BASE_URL and contain "code=") and closes; the
 *                                              page only says what happened (cancelled, or "you can close this window").
 *   POST /auth/studio-app/v1/twitch/token      form body action=redirect&client_id=…&grant_type=authorization_code&code=…
 *                                              or …&grant_type=refresh_token&refresh_token=…. The server adds the client
 *                                              secret and asks Twitch. Answers JSON {access_token, refresh_token, expires_in}
 *                                              or {error, error_description}.
 *
 * Every JSON answer is HTTP 200: the app fetches with CURLOPT_FAILONERROR, so a 4xx/5xx reads as "no answer" and never reaches
 * its error handling. "invalid_grant" makes the app ask the user to sign in again (a revoked token, or a refresh token that
 * belongs to another Twitch app, such as one imported from stock OBS).
 *
 * Nothing is stored: no session, no cookie, no database. Codes and tokens are never logged.
 * One scope, channel:read:stream_key: the app reads the user's login and stream key. The chat, activity feed, stream info and
 * stats docks are Twitch's own pages, signed in by the twitch.tv cookies the sign-in window keeps.
 * No state parameter: the app takes the code from the callback URL before any page code runs, and its token request carries
 * only the code (OBS's protocol), so a state would check nothing.
 * Rate limited by the /auth limiter in dashboard/server.js (60 requests per 15 minutes per address); the app asks for a token
 * at sign-in and when the old one expires (about every 4 hours while it runs).
 *
 * Redirect URL registered on the Twitch app (owner, 2026-12-14):
 *   https://certifriedmultitool.com/auth/studio-app/v1/twitch/callback
 */
import express from 'express';
import axios from 'axios';
import logger from '../../utils/logger.js';
import { siteTitle } from '../../core/names.js';

const LOG = '[StudioAppAuth]';
export const BASE_PATH = '/auth/studio-app/v1/twitch';
export const SCOPES = ['channel:read:stream_key'];
const TWITCH_AUTHORIZE = 'https://id.twitch.tv/oauth2/authorize';
const TWITCH_TOKEN = 'https://id.twitch.tv/oauth2/token';
// Twitch codes and tokens are short lowercase alphanumerics; anything else is not one.
const TOKENISH = /^[A-Za-z0-9_.-]{1,512}$/;

const dashboardUrl = (env) => (env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');
export const redirectUri = (env = process.env) => `${dashboardUrl(env)}${BASE_PATH}/callback`;

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(title, text) {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(siteTitle(title))}</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:48px 24px;background:#16161a;color:#e8e8ee}
main{max-width:32rem;margin:0 auto}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0;color:#b4b4c0}</style></head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main></body></html>`;
}

/**
 * The three handlers. http is axios-shaped (post); env and log are injectable for tests.
 */
export function createStudioAppAuth({ http = axios, env = process.env, log = logger } = {}) {
    const reply = (res, body) => res.set('Cache-Control', 'no-store').status(200).json(body);
    const fail = (res, error, description) => reply(res, { error, error_description: description });

    function redirect(req, res) {
        const clientId = env.TWITCH_CLIENT_ID;
        if (!clientId) {
            log.error(`${LOG} TWITCH_CLIENT_ID is not set; Studio app Twitch sign-in is off`);
            return res.status(503).set('Cache-Control', 'no-store').type('html')
                .send(page('Twitch sign-in is not available', 'CertiFried could not start the Twitch sign-in. Close this window and try again later.'));
        }
        const params = new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirectUri(env),
            response_type: 'code',
            scope: SCOPES.join(' '),
            force_verify: 'true',
        });
        return res.set('Cache-Control', 'no-store').redirect(302, `${TWITCH_AUTHORIZE}?${params}`);
    }

    function callback(req, res) {
        // The URL carries the code: keep it out of caches and out of any Referer.
        res.set({
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        }).type('html');
        if (typeof req.query.code === 'string' && req.query.code) {
            return res.status(200).send(page('Signed in to Twitch', 'CertiFried Studio has the sign-in. You can close this window.'));
        }
        const why = typeof req.query.error_description === 'string' && req.query.error_description
            ? req.query.error_description.slice(0, 300)
            : 'No sign-in was given.';
        return res.status(200).send(page('Twitch sign-in was cancelled', `${why} Close this window and choose Connect Account again to retry.`));
    }

    async function token(req, res) {
        const body = req.body || {};
        const clientId = env.TWITCH_CLIENT_ID;
        const secret = env.TWITCH_CLIENT_SECRET;
        if (!clientId || !secret) {
            log.error(`${LOG} TWITCH_CLIENT_ID or TWITCH_CLIENT_SECRET is not set; Studio app Twitch sign-in is off`);
            return fail(res, 'server_error', 'Twitch sign-in is not set up on the CertiFried server.');
        }
        if (body.client_id !== clientId) return fail(res, 'invalid_client', 'This app is not CertiFried Studio.');

        let params;
        if (body.grant_type === 'authorization_code') {
            if (typeof body.code !== 'string' || !TOKENISH.test(body.code)) return fail(res, 'invalid_request', 'The sign-in code is missing.');
            params = { client_id: clientId, client_secret: secret, grant_type: 'authorization_code', code: body.code, redirect_uri: redirectUri(env) };
        } else if (body.grant_type === 'refresh_token') {
            if (typeof body.refresh_token !== 'string' || !TOKENISH.test(body.refresh_token)) {
                return fail(res, 'invalid_grant', 'The saved Twitch sign-in is not valid. Sign in again.');
            }
            params = { client_id: clientId, client_secret: secret, grant_type: 'refresh_token', refresh_token: body.refresh_token };
        } else {
            return fail(res, 'unsupported_grant_type', 'Unknown grant type.');
        }

        try {
            const r = await http.post(TWITCH_TOKEN, null, { params, timeout: 15000 });
            const d = r?.data || {};
            if (typeof d.access_token !== 'string' || !d.access_token || typeof d.refresh_token !== 'string' || !d.refresh_token) {
                log.warn(`${LOG} ${params.grant_type}: Twitch answered without a token`);
                return fail(res, 'server_error', 'Twitch did not return a sign-in. Try again.');
            }
            const expiresIn = Number.isFinite(Number(d.expires_in)) ? Math.max(0, Math.floor(Number(d.expires_in))) : 0;
            return reply(res, { access_token: d.access_token, refresh_token: d.refresh_token, expires_in: expiresIn });
        } catch (err) {
            const status = err?.response?.status;
            if (status === 400 || status === 401) {
                // Twitch: {status, message} such as "Invalid authorization code" / "Invalid refresh token".
                const msg = typeof err.response.data?.message === 'string' ? err.response.data.message.slice(0, 200) : 'Twitch refused the sign-in.';
                log.info(`${LOG} ${params.grant_type}: Twitch refused (${status} ${msg})`);
                return fail(res, 'invalid_grant', msg);
            }
            log.warn(`${LOG} ${params.grant_type}: Twitch did not answer (${status || err?.code || 'error'})`);
            return fail(res, 'server_error', 'Twitch did not answer. Try again in a minute.');
        }
    }

    return { redirect, callback, token };
}

export function createStudioAppAuthRouter(deps) {
    const h = createStudioAppAuth(deps);
    const router = express.Router();
    router.get(`${BASE_PATH}/redirect`, h.redirect);
    router.get(`${BASE_PATH}/callback`, h.callback);
    // express.urlencoded is applied globally in server.js; repeated here so the route works mounted on its own (tests, staging).
    router.post(`${BASE_PATH}/token`, express.urlencoded({ extended: false, limit: '8kb' }), (req, res, next) => h.token(req, res).catch(next));
    return router;
}

export default createStudioAppAuthRouter();
