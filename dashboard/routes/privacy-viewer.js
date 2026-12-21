/*
 * /privacy/viewer (H-772): viewers in a streamer's channel who have no CertiFried account export or delete the stream
 * bot data keyed to their Twitch or Kick account, in every streamer's channel. No login to CertiFried; they prove the
 * account with an identity-only sign-in (core/stream-bot/viewer-signin.js: Twitch with no scopes, Kick user:read).
 *
 *   GET  /privacy/viewer                     the page: sign-in buttons, or what is held and the two actions
 *   GET  /privacy/viewer/export              JSON download (signed in; rate limited)
 *   POST /privacy/viewer/delete              { confirm: 'DELETE' } (signed in; CSRF; rate limited)
 *   POST /privacy/viewer/sign-out            forget the signed-in accounts (CSRF)
 *   POST /privacy/viewer/opt-out             { level: 'none' | 'chat' | 'all' } (signed in; CSRF; rate limited): stop future
 *                                            collection for the signed-in accounts (core/viewer-optouts.js, migration 548)
 *   GET  /privacy/viewer/:provider           start the Twitch or Kick sign-in (rate limited); ?return=/prize/<token> comes back to a
 *                                            giveaway prize page (Wave H) instead of this page
 *   GET  /privacy/viewer/:provider/callback  finish it; the account is kept in this browser's session for 30 minutes
 *
 * What it covers: core/stream-bot/privacy.js exportForAccounts / deleteForAccounts (events where they are the actor,
 * chat included where a streamer keeps chat; {db:} values; song requests and likes) and, for Twitch, the historical
 * followed-channels list (core/twitch-follows-archive.js), and (2026-11-22, `platform`: core/platform-account-privacy.js)
 * Twitch analytics viewer data (sampled chat, chat notifications, chatter sightings, follows, subs, Bits), the Tokes chat
 * bot's records, and counts of moderation records and KumaBot Defender list entries (kept). Redirect URLs to register on the apps:
 *   <DASHBOARD_URL>/privacy/viewer/twitch/callback   (Twitch app TWITCH_CLIENT_ID)
 *   <DASHBOARD_URL>/privacy/viewer/kick/callback     (Kick app KICK_BOT_CLIENT_ID or KICK_CLIENT_ID)
 *   <DASHBOARD_URL>/privacy/viewer/youtube/callback  (Google client GOOGLE_OAUTH_CLIENT_ID; H-741)
 * Literal paths come before /:provider. Tested in tests/privacy-viewer.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import logger from '../../utils/logger.js';
import { createViewerSignIn, ViewerSignInError } from '../../core/stream-bot/viewer-signin.js';

const SESSION_MS = 30 * 60_000;
const PROVIDERS = new Set(['twitch', 'kick', 'youtube']);
const LOG = '[PrivacyViewer]';

const MESSAGES = Object.freeze({
    expired: 'That sign-in expired or was started in another tab. Try again.',
    denied: 'You cancelled the sign-in.',
    no_code: 'The sign-in did not finish. Try again.',
    provider: 'Twitch, Kick or YouTube did not confirm your account. Try again in a minute.',
    scopes: 'That sign-in asked for more than your identity, so it was refused. Try again.',
    unavailable: 'That sign-in is not set up on this server yet. Email support@certifriedmultitool.com instead.',
    deleted: 'Done. Your data is deleted.',
    optout_none: 'Saved. CertiFried keeps your data as normal again.',
    optout_chat: 'Saved. From now on CertiFried does not keep your chat.',
    optout_all: 'Saved. From now on CertiFried does not keep anything about you.',
    optout_failed: 'Your choice was not saved. Try again in a minute.',
    confirm: 'Type DELETE in the box to confirm.',
});

/** The signed-in accounts still valid in this session (one per platform). */
export function sessionAccounts(session, now = Date.now()) {
    const list = Array.isArray(session?.privacyViewer?.accounts) ? session.privacyViewer.accounts : [];
    return list.filter((a) => a && PROVIDERS.has(a.platform) && (a.platform === 'youtube' ? /^UC[A-Za-z0-9_-]{22}$/ : /^\d{1,20}$/).test(String(a.id)) && now - Number(a.at || 0) < SESSION_MS);
}

/**
 * The router. deps: signIn (createViewerSignIn result), privacy (createStreamBotPrivacy result), follows
 * ({ followsExport, followsDelete } with db bound), youtubeLinked (async channelId → true when that channel is linked
 * to a stream bot or multicast as a CertiFried YouTube sign-in), now, limits (false turns the rate limits off for tests).
 *
 * Google access: nothing here revokes a Google grant, not on sign-in, sign-out or delete (viewer-signin.js says why: a
 * Google revoke also unlinks the stream bot's YouTube link for that account). No Google token is kept, so there is
 * nothing to revoke anyway. The page tells a YouTube viewer how to remove the youtube.readonly grant themselves: on
 * Google's third-party connections page, or, when the channel is also linked to CertiFried, from Connections (removing
 * CertiFried on Google's page would unlink the stream bot too).
 */
export function createPrivacyViewerRouter({ signIn, privacy, follows = null, platform = null, youtubeLinked = null, optouts = null, now = () => Date.now(), limits = true } = {}) {
    const router = express.Router();
    const lim = (windowMs, max) => (limits ? rateLimit({ windowMs, max, standardHeaders: true, legacyHeaders: false, message: 'Too many tries. Wait a few minutes.' }) : (req, res, next) => next());
    const startLimiter = lim(10 * 60_000, 20);
    const exportLimiter = lim(60 * 60_000, 6);
    const deleteLimiter = lim(60 * 60_000, 6);
    const optOutLimiter = lim(60 * 60_000, 20);
    const form = express.urlencoded({ extended: false, limit: '4kb' });

    const accountsOf = (req) => sessionAccounts(req.session, now());
    const plain = (accounts) => accounts.map(({ platform, id }) => ({ platform, id }));
    const withLogin = (accounts) => accounts.map(({ platform, id, login }) => ({ platform, id, login: login || null }));

    /** The opt-out of the signed-in accounts: 'none' | 'chat' | 'all', or 'mixed' when they differ; null when unavailable. */
    async function optOutOf(accounts) {
        if (!optouts || !accounts.length) return null;
        const map = await optouts.getFor(plain(accounts));
        const levels = [...new Set(accounts.map((a) => map[`${a.platform}:${a.id}`] || 'none'))];
        return levels.length === 1 ? levels[0] : 'mixed';
    }

    async function gather(accounts) {
        const out = await privacy.exportForAccounts(plain(accounts));
        const tables = { ...out.tables };
        const twitchIds = accounts.filter((a) => a.platform === 'twitch').map((a) => a.id);
        if (follows && twitchIds.length) {
            const rows = await follows.followsExport(twitchIds);
            if (rows.length) tables.twitch_user_follows = { total: rows.length, rows, note: 'Historical: the channels you followed, read once on 2026-10-28; no longer collected' };
        }
        // Twitch and Kick opt-outs come with the platform export (core/platform-account-privacy.js); YouTube ones from here.
        const youtube = accounts.filter((a) => a.platform === 'youtube');
        if (optouts && youtube.length) {
            const map = await optouts.getFor(plain(youtube));
            const rows = Object.entries(map).map(([k, level]) => ({ platform: k.split(':')[0], platform_user_id: k.slice(k.indexOf(':') + 1), level }));
            if (rows.length) tables.viewer_privacy_optouts = { total: rows.length, rows, note: 'Your choice to stop future collection. It is kept after a delete so the stream bot keeps leaving you out; change it on /privacy/viewer.' };
        }
        if (platform) {
            const p = await platform.platformExport(plain(accounts));
            for (const [name, t] of Object.entries(p.tables)) tables[tables[name] ? `${name}_by_platform_account` : name] = t;
            const counts = Object.entries(p.withheld || {});
            if (counts.length) {
                tables.moderation_records_withheld = {
                    total: counts.reduce((sum, [, n]) => sum + n, 0),
                    rows: counts.map(([table, n]) => ({ table, rows: n })),
                    note: 'Moderation records about these accounts in a streamer\'s channel, and KumaBot Defender ban-list entries, are kept and not included; these are the counts. Ask the streamer\'s moderators, or email support@certifriedmultitool.com to appeal a ban-list entry.',
                };
            }
        }
        return { tables, note: out.note };
    }

    /** For a signed-in YouTube account: { linked } (null when none). A failed check says linked, the safe advice. */
    async function youtubeAccess(accounts) {
        const yt = accounts.find((a) => a.platform === 'youtube');
        if (!yt) return null;
        if (!youtubeLinked) return { linked: false };
        try { return { linked: !!(await youtubeLinked(String(yt.id))) }; } catch (err) {
            logger.warn(`${LOG} linked-channel check failed`, { error: err?.message });
            return { linked: true };
        }
    }

    function render(req, res, locals = {}) {
        const accounts = accountsOf(req);
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.render('privacy-viewer', {
            user: req.user || null,
            accounts: accounts.map(({ platform, login, name }) => ({ platform, login, name })),
            providers: { twitch: signIn.configured('twitch'), kick: signIn.configured('kick'), youtube: signIn.configured('youtube') },
            counts: null, message: null, error: null, deleted: null, youtubeAccess: null, optOut: null, ...locals,
        });
    }

    router.get('/privacy/viewer', async (req, res) => {
        const accounts = accountsOf(req);
        const flash = req.session?.privacyViewerFlash || null;
        if (req.session) delete req.session.privacyViewerFlash;
        let counts = null;
        let optOut = null;
        if (accounts.length) {
            try {
                const g = await gather(accounts);
                counts = Object.entries(g.tables).filter(([table]) => !table.startsWith('viewer_privacy_optouts')).map(([table, t]) => ({ table, total: t.total }));
                optOut = await optOutOf(accounts);
            } catch (err) {
                logger.warn(`${LOG} counting failed`, { error: err?.message });
                return render(req, res, { error: 'Your data could not be read just now. Try again in a minute.' });
            }
        }
        return render(req, res, { counts, optOut, youtubeAccess: await youtubeAccess(accounts), message: flash?.message || null, error: flash?.error || null, deleted: flash?.deleted || null });
    });

    router.get('/privacy/viewer/export', exportLimiter, async (req, res) => {
        const accounts = accountsOf(req);
        if (!accounts.length) return res.redirect('/privacy/viewer');
        try {
            const g = await gather(accounts);
            const payload = {
                generated_at: new Date(now()).toISOString(),
                accounts: accounts.map(({ platform, id, login }) => ({ platform, id, login })),
                about: 'Data CertiFried holds about these Twitch, Kick and YouTube accounts in every streamer\'s channel: stream bot records, Twitch analytics viewer data and the Tokes chat bot. ' + g.note,
                tables: g.tables,
            };
            logger.info(`${LOG} export`, { platforms: accounts.map((a) => a.platform), tables: Object.keys(g.tables).length });
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="certifried-viewer-data-${new Date(now()).toISOString().slice(0, 10)}.json"`);
            return res.send(JSON.stringify(payload, null, 1));
        } catch (err) {
            logger.error(`${LOG} export failed`, { error: err?.message });
            return render(req, res, { error: 'The export could not be made just now. Try again in a minute.' });
        }
    });

    router.post('/privacy/viewer/delete', deleteLimiter, form, async (req, res) => {
        const accounts = accountsOf(req);
        if (!accounts.length) return res.redirect('/privacy/viewer');
        if (String(req.body?.confirm || '').trim() !== 'DELETE') {
            req.session.privacyViewerFlash = { error: MESSAGES.confirm };
            return res.redirect(303, '/privacy/viewer');
        }
        try {
            const { deleted } = await privacy.deleteForAccounts(plain(accounts));
            const twitchIds = accounts.filter((a) => a.platform === 'twitch').map((a) => a.id);
            if (follows && twitchIds.length) {
                const n = await follows.followsDelete(twitchIds);
                if (n) deleted.twitch_user_follows = (deleted.twitch_user_follows || 0) + n;
            }
            if (platform) {
                const p = await platform.platformDelete(plain(accounts));
                for (const [t, n] of Object.entries(p.deleted)) deleted[t] = (deleted[t] || 0) + n;
            }
            logger.info(`${LOG} delete`, { platforms: accounts.map((a) => a.platform), rows: Object.values(deleted).reduce((s, n) => s + n, 0) });
            req.session.privacyViewerFlash = { message: MESSAGES.deleted, deleted: Object.entries(deleted).map(([table, n]) => ({ table, n })) };
            return res.redirect(303, '/privacy/viewer');
        } catch (err) {
            logger.error(`${LOG} delete failed`, { error: err?.message });
            req.session.privacyViewerFlash = { error: 'The delete did not finish. Nothing more was removed; try again, or email support@certifriedmultitool.com.' };
            return res.redirect(303, '/privacy/viewer');
        }
    });

    router.post('/privacy/viewer/opt-out', optOutLimiter, form, async (req, res) => {
        const accounts = accountsOf(req);
        if (!accounts.length || !optouts) return res.redirect(303, '/privacy/viewer');
        const choice = String(req.body?.level || '');
        if (!['none', 'chat', 'all'].includes(choice)) return res.redirect(303, '/privacy/viewer');
        try {
            await optouts.setFor(withLogin(accounts), choice === 'none' ? null : choice);
            logger.info(`${LOG} opt-out`, { platforms: accounts.map((a) => a.platform), level: choice });
            req.session.privacyViewerFlash = { message: MESSAGES[`optout_${choice}`] };
        } catch (err) {
            logger.error(`${LOG} opt-out failed`, { error: err?.message });
            req.session.privacyViewerFlash = { error: MESSAGES.optout_failed };
        }
        return res.redirect(303, '/privacy/viewer');
    });

    router.post('/privacy/viewer/sign-out', form, (req, res) => {
        if (req.session) delete req.session.privacyViewer;
        return res.redirect(303, '/privacy/viewer');
    });

    router.get('/privacy/viewer/:provider', startLimiter, (req, res) => {
        const provider = String(req.params.provider);
        if (!PROVIDERS.has(provider)) return res.status(404).send('Not found');
        try {
            const s = signIn.start(provider);
            // Wave H (#52): a giveaway prize page sends the winner here to prove their account, then back (only /prize/<token>).
            const back = typeof req.query?.return === 'string' && /^\/prize\/[A-Za-z0-9_-]{20,64}$/.test(req.query.return) ? req.query.return : null;
            req.session.privacyViewerAuth = { provider, state: s.state, verifier: s.verifier, at: now(), back };
            return res.redirect(s.url);
        } catch (err) {
            req.session.privacyViewerFlash = { error: MESSAGES[err instanceof ViewerSignInError ? err.reason : 'provider'] || MESSAGES.provider };
            return res.redirect(303, '/privacy/viewer');
        }
    });

    router.get('/privacy/viewer/:provider/callback', startLimiter, async (req, res) => {
        const provider = String(req.params.provider);
        if (!PROVIDERS.has(provider)) return res.status(404).send('Not found');
        const saved = req.session?.privacyViewerAuth || null;
        if (req.session) delete req.session.privacyViewerAuth;
        try {
            const who = await signIn.finish(provider, { code: req.query.code, error: req.query.error, state: req.query.state }, saved);
            const others = sessionAccounts(req.session, now()).filter((a) => a.platform !== who.platform);
            req.session.privacyViewer = { accounts: [...others, { ...who, at: now() }] };
            logger.info(`${LOG} signed in`, { platform: who.platform });
            return res.redirect(303, saved?.back && /^\/prize\/[A-Za-z0-9_-]{20,64}$/.test(saved.back) ? saved.back : '/privacy/viewer');
        } catch (err) {
            const reason = err instanceof ViewerSignInError ? err.reason : 'provider';
            if (!(err instanceof ViewerSignInError)) logger.warn(`${LOG} sign-in failed`, { provider, error: err?.message });
            req.session.privacyViewerFlash = { error: MESSAGES[reason] || MESSAGES.provider };
            return res.redirect(303, '/privacy/viewer');
        }
    });

    return router;
}

/** The live router: real sign-in credentials, the stream bot tables and twitch_user_follows. */
export async function createLiveRouter() {
    const [{ default: pool }, { createStreamBotPrivacy }, { createStore }, archive] = await Promise.all([
        import('../../utils/db.js'), import('../../core/stream-bot/privacy.js'), import('../../core/stream-bot/store.js'),
        import('../../core/twitch-follows-archive.js'),
    ]);
    const platformPrivacy = await import('../../core/platform-account-privacy.js');
    const optouts = await import('../../core/viewer-optouts.js');
    const signIn = createViewerSignIn({
        baseUrl: (process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, ''),
        creds: {
            twitch: { clientId: process.env.TWITCH_CLIENT_ID, clientSecret: process.env.TWITCH_CLIENT_SECRET },
            kick: { clientId: process.env.KICK_BOT_CLIENT_ID || process.env.KICK_CLIENT_ID, clientSecret: process.env.KICK_BOT_CLIENT_SECRET || process.env.KICK_CLIENT_SECRET },
            // YouTube (H-741): the stream bot's Google client; off while it is not set or STREAM_BOT_YOUTUBE is '0'.
            youtube: process.env.STREAM_BOT_YOUTUBE === '0' ? {} : { clientId: process.env.GOOGLE_OAUTH_CLIENT_ID, clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET },
        },
        logger,
    });
    const privacy = createStreamBotPrivacy({ store: createStore({ db: pool }), db: pool, rowLimit: 1000 });
    const follows = { followsExport: (ids) => archive.followsExport(pool, ids), followsDelete: (ids) => archive.followsDelete(pool, ids) };
    // Is this YouTube channel also a CertiFried YouTube sign-in (stream bot "Link YouTube" or multicast)? Then the page
    // sends the viewer to Connections rather than Google's page, which would remove that link as well.
    const youtubeLinked = async (channelId) => {
        try {
            const [rows] = await pool.query("SELECT 1 FROM stream_platform_accounts WHERE platform = 'youtube' AND platform_user_id = ? LIMIT 1", [channelId]);
            return rows.length > 0;
        } catch (err) {
            if (err?.code === 'ER_NO_SUCH_TABLE') return false;
            throw err;
        }
    };
    const platform = {
        platformExport: (accounts) => platformPrivacy.platformExport(pool, accounts, { rowLimit: 1000 }),
        platformDelete: (accounts) => platformPrivacy.platformDelete(pool, accounts),
    };
    return createPrivacyViewerRouter({ signIn, privacy, follows, platform, youtubeLinked, optouts });
}

/** Mounted by dashboard/server.js: builds the live router on the first /privacy/viewer request. */
const lazy = express.Router();
let live = null;
lazy.use((req, res, next) => {
    if (req.path !== '/privacy/viewer' && !req.path.startsWith('/privacy/viewer/')) return next();
    if (!live) live = createLiveRouter().catch((err) => { live = null; throw err; });
    live.then((r) => r(req, res, next)).catch((err) => {
        logger.error(`${LOG} could not start`, { error: err?.message });
        next(err);
    });
});

export default lazy;
