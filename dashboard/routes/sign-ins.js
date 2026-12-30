/*
 * Your sign-ins (core/sign-ins.js).
 *
 *   GET  /settings/sign-ins               the browsers signed in with this Discord account, and the new sign-in message switch
 *   POST /api/me/sign-ins/sign-out        { id }   one other browser
 *   POST /api/me/sign-ins/sign-out-others          every other browser
 *
 * The switch saves through POST /api/me/preferences { signInMessages }. Writes need the CSRF token (global middleware).
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getSessionStore } from '../config/session.js';
import { listSignIns, signOut, signOutOthers } from '../../core/sign-ins.js';
import { getPreferences } from '../../core/user-preferences.js';

export function createSignInsRouter({ store = getSessionStore(), preferences = getPreferences } = {}) {
    const router = express.Router();
    const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
    const writeLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `signins:${req.user?.id || 'anon'}` });
    const needApi = (req, res, next) => (signedIn(req) ? next() : res.status(401).json({ ok: false, error: 'You are signed out. Sign in again and retry.' }));
    const api = (fn) => async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try { await fn(req, res); } catch (err) {
            logger.error('[SignIns] request failed', { path: req.path, error: err.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'Something went wrong. Try again.' });
        }
    };

    router.get('/settings/sign-ins', async (req, res) => {
        if (!signedIn(req)) return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/settings/sign-ins'));
        try {
            const [signIns, prefs] = await Promise.all([listSignIns(store, req.user.id, req.sessionID), preferences(req.user.id)]);
            return res.set('Cache-Control', 'no-store').render('settings-sign-ins', { user: req.user, signIns, messages: prefs.signInMessages !== false });
        } catch (err) {
            logger.error('[SignIns] page failed', { error: err.message });
            return res.status(500).render('error-tailwind', { user: req.user, error: 'Your sign-ins could not be loaded. Try again in a minute.' });
        }
    });
    router.post('/api/me/sign-ins/sign-out', needApi, writeLimit, api(async (req, res) => {
        const r = await signOut(store, req.user.id, String(req.body?.id || ''), req.sessionID);
        if (r.current) return res.status(400).json({ ok: false, error: 'This is the browser you are using. Use Log out instead.' });
        return res.json({ ok: true, ended: r.ended });
    }));
    router.post('/api/me/sign-ins/sign-out-others', needApi, writeLimit, api(async (req, res) => {
        res.json({ ok: true, ...(await signOutOthers(store, req.user.id, req.sessionID)) });
    }));
    return router;
}

export default createSignInsRouter();
