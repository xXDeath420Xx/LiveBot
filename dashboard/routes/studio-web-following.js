/*
 * Studio Web: Following list and follow-back check (competitor gaps #73 and #74, un-dropped 2026-11-23), and the follower list
 * (gap #71, Wave H: the "Followers" tab, everyone who follows you with the date and how long, and its CSV).
 *
 *   GET /studio/web/following                     the page (signed in); /js/studio-web/following.js reads the API below
 *   GET /stream/bot/api/following[?refresh=1]     { ok, me, fetchedAt, cached, following, followBack }   (session; 401 JSON without)
 *   GET /stream/bot/api/following.csv?list=following|followers|followYouOnly|youFollowOnly|mutual   the CSV, built on the fly
 *
 * Read live from Twitch with the signed-in streamer's own Stream bot grant (core/stream-bot/following.js): the channels they
 * follow (user:read:follows) and who follows them (moderator:read:followers). As the privacy page promises, the lists are held
 * only in this process's memory for at most three minutes and are never written to the database or a log. The profile is only
 * looked up (getProfileByOwner), never created here.
 *
 * Missing scope: the following list answers 409 { error: 'missing_scope', message: 'Reconnect Twitch to enable …' (scope-plan.js
 * reconnectPrompt), reconnectHref: the Stream bot Twitch sign-in }. A grant without moderator:read:followers still gets the list;
 * followBack then carries the same kind of prompt. Nothing here follows or unfollows anyone (Twitch has no API for it) or sends
 * anything to chat. Rate limits per user: page loads 30 a minute, CSV 20. Literal paths only; no router.use.
 * Tested in tests/studio-web-following.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { getStreamBot } from '../../core/stream-bot/index.js';
import { reconnectPrompt } from '../../core/stream-bot/scope-plan.js';
import { createFollowing, toCsv, CSV_KINDS, FOLLOWS_SCOPE, FOLLOWERS_SCOPE } from '../../core/stream-bot/following.js';

const LOG = '[StudioWebFollowing]';
export const RECONNECT_TWITCH = '/auth/twitch/streambot';      // the one-click Stream bot Twitch sign-in (same as the permissions banner)
export const CONNECTIONS = '/stream/bot/connections';
export const LIST_CAP = 5000;                                   // rows per list in the JSON; counts are exact, the CSV has every row
const FEATURE = 'the following list and follow-back check';
const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);

/** Plain words for a GrantError from the Stream bot grant. */
export function grantProblem(err, feature = FEATURE, scope = FOLLOWS_SCOPE) {
    if (err?.code === 'missing_scope') {
        return { status: 409, error: 'missing_scope', scope, reconnectHref: RECONNECT_TWITCH,
            message: reconnectPrompt('twitch', feature, scope, ['granted']) || `Reconnect Twitch to enable ${feature}.` };
    }
    if (err?.code === 'no_grant') return { status: 409, error: 'no_grant', reconnectHref: CONNECTIONS, message: 'Connect Twitch to the stream bot on the Connections page first.' };
    if (err?.code === 'needs_reauth') return { status: 409, error: 'needs_reauth', reconnectHref: RECONNECT_TWITCH, message: 'Twitch no longer accepts the stream bot\'s access. Reconnect Twitch to see who you follow.' };
    return null;
}

const cap = (list) => (Array.isArray(list) ? list.slice(0, LIST_CAP) : []);

/** The JSON the page reads (lists cut to LIST_CAP; counts stay exact). */
export function view(r) {
    const fb = r.followBack || {};
    let followBack;
    if (fb.ok) {
        followBack = { ok: true, followersTotal: fb.followersTotal, followersRead: fb.followersRead, partial: !!fb.partial, counts: fb.counts,
            lists: { followers: cap(fb.lists.followers), followYouOnly: cap(fb.lists.followYouOnly), youFollowOnly: cap(fb.lists.youFollowOnly), mutual: cap(fb.lists.mutual) } };
    } else {
        const g = grantProblem({ code: fb.error }, 'the follow-back check', FOLLOWERS_SCOPE);
        followBack = g ? { ok: false, error: g.error, message: g.message, reconnectHref: g.reconnectHref }
            : { ok: false, error: 'twitch', message: fb.message || 'Twitch did not answer. Try again in a minute.' };
    }
    return {
        ok: true, me: r.me, fetchedAt: r.fetchedAt, cached: !!r.cached, cacheSeconds: Math.round((r.cacheMs || 0) / 1000),
        following: { total: r.following.total, count: r.following.count, truncated: !!r.following.truncated, liveCount: r.following.liveCount, channels: cap(r.following.channels) },
        followBack, listCap: LIST_CAP,
    };
}

export function createFollowingRouter({ getSb = getStreamBot, makeFollowing = createFollowing, limits = {} } = {}) {
    const router = express.Router();
    const lim = { read: 30, csv: 20, ...limits };
    const userKey = (req) => `u:${String(req.user?.id || 'anon')}`;
    const limiter = (max) => rateLimit({ windowMs: 60_000, max, standardHeaders: true, legacyHeaders: false, keyGenerator: userKey,
        message: { ok: false, error: 'rate_limited', message: 'Too many requests. Wait a minute.' } });
    const readLimiter = limiter(lim.read);
    const csvLimiter = limiter(lim.csv);
    let svc = null;   // one per process: its short cache is shared by the page and the CSV

    function needPage(req, res, next) {
        if (signedIn(req)) return next();
        return res.redirect('/auth/discord?returnTo=' + encodeURIComponent('/studio/web/following'));
    }
    function needApi(req, res, next) {
        if (signedIn(req)) return next();
        return res.status(401).json({ ok: false, error: 'signed_out', message: 'You are signed out. Sign in again and retry.' });
    }

    /** Load for the signed-in user; answers the request itself on a problem and returns null. */
    async function loadFor(req, res, { refresh = false } = {}) {
        const sb = await getSb();
        const profile = await sb.store.getProfileByOwner(req.user.id);
        if (!profile) {
            res.status(409).json({ ok: false, error: 'no_profile', reconnectHref: CONNECTIONS, message: 'Set up the stream bot and connect Twitch on the Connections page first.' });
            return null;
        }
        if (!svc) svc = makeFollowing({ auth: sb.auth, logger });
        try {
            const r = await svc.load(profile.id, { refresh });
            return { ...r, cacheMs: svc.cacheMs };
        } catch (err) {
            const g = grantProblem(err);
            if (g) { res.status(g.status).json({ ok: false, error: g.error, scope: g.scope || null, message: g.message, reconnectHref: g.reconnectHref }); return null; }
            if (err?.status) {
                res.status(502).json({ ok: false, error: 'twitch', message: String(err.message || 'Twitch did not answer.').slice(0, 200) });
                return null;
            }
            throw err;
        }
    }

    const route = (fn) => async (req, res) => {
        try {
            await fn(req, res);
        } catch (err) {
            // The error text only: never the lists.
            logger.error(`${LOG} failed`, { path: req.path, error: err?.message });
            if (!res.headersSent) res.status(500).json({ ok: false, error: 'server_error', message: 'Something went wrong. Try again.' });
        }
    };

    router.get('/studio/web/following', needPage, (req, res) => {
        try {
            res.setHeader('Cache-Control', 'no-store');
            res.render('studio-web-following', { user: req.user });
        } catch (err) {
            logger.error(`${LOG} page failed`, { error: err?.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'This Studio Web page could not be loaded. Try again in a minute.' });
        }
    });

    // Literal path before the plain one (Express matches in order; neither has a :param).
    router.get('/stream/bot/api/following.csv', needApi, csvLimiter, route(async (req, res) => {
        const kind = Object.hasOwn(CSV_KINDS, String(req.query.list || '')) ? String(req.query.list) : 'following';
        const r = await loadFor(req, res);
        if (!r) return;
        let rows;
        if (kind === 'following') rows = r.following.channels;
        else if (r.followBack?.ok) {
            const live = new Map(r.following.channels.map((c) => [c.id, c.live]));
            rows = (r.followBack.lists[kind] || []).map((c) => ({ ...c, live: c.live ?? live.get(c.id) ?? null }));
        } else {
            const g = grantProblem({ code: r.followBack?.error }, 'the follow-back check', FOLLOWERS_SCOPE);
            res.status(409).json({ ok: false, error: g?.error || 'twitch', message: g?.message || r.followBack?.message || 'The follow-back check is not available.', reconnectHref: g?.reconnectHref || null });
            return;
        }
        const day = String(r.fetchedAt || new Date().toISOString()).slice(0, 10);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="twitch-${CSV_KINDS[kind].file}-${day}.csv"`);
        res.send(`﻿${toCsv(rows, kind)}`);
    }));

    router.get('/stream/bot/api/following', needApi, readLimiter, route(async (req, res) => {
        const r = await loadFor(req, res, { refresh: String(req.query.refresh || '') === '1' });
        if (!r) return;
        res.setHeader('Cache-Control', 'no-store');
        res.json(view(r));
    }));

    return router;
}

export default createFollowingRouter();
