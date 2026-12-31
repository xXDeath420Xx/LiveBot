/*
 * A person proves which Bungie account is theirs, and says in which servers it is shown (core/destiny/signin.js).
 *
 *   GET  /link/bungie[?guild=<id>]   the page; `guild` is the server they came from (the button of /destiny link)
 *   POST /link/bungie/start          { guild }  to Bungie's sign-in
 *   GET  /link/bungie/callback       back from it: the address entered at Bungie, letter for letter redirectUrl()
 *   POST /link/bungie/servers        { guild, show }  show or hide the account in one of their servers that uses Destiny 2
 *   POST /link/bungie/remove         forget the account everywhere
 *
 * Our application at Bungie is a public client: no secret proves that a code comes from a sign-in that began here. So the state does it all.
 * It is 256 random bits, kept in the session of the browser that started together with the Discord account signed in there, and it is gone
 * with the first answer, whatever that answer is, or after ten minutes. A link somebody started is finished in the same browser by the same
 * person or not at all; an address with a code that was sent to somebody else does nothing there.
 * The web server writes the address of the callback, code included, into its log. So a code that comes with a refusal is used up at once
 * (burnCode): exchanged, and the answer thrown away. A code that was accepted has been exchanged anyway. At most BURNS a minute, so that
 * nobody can make us ask Bungie all day.
 * Only the signed-in person's own rows are read or written. POSTs are CSRF-checked by the global middleware.
 */
import crypto from 'node:crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { BungieError, NOT_READY, notReady } from '../../core/destiny/bungie.js';
import { linkMember, linkOf, readAccount, unlinkMember } from '../../core/destiny/links.js';
import { accountOfMember, authorizeUrl, burnCode, canSignIn, confirmAccount, forgetAccount, PAGE, whoSignedIn } from '../../core/destiny/signin.js';

const STATE_MS = 10 * 60_000;
const BURNS = 20;
const SERVER = /^\d{15,25}$/;

/** Is this person in that server? Asked of the bot that serves it. */
async function inServer(guildId, userId) {
    const guild = globalThis.botManager?.getClientForGuild?.(guildId)?.guilds?.cache?.get(guildId);
    return !!guild && !!await guild.members.fetch(userId).catch(() => null);
}

/** The person's servers with Destiny 2 on, and whether the account is shown there: [{ id, name, shown }]. */
async function serversOf(user) {
    const names = new Map((user.guilds || []).map((g) => [String(g.id), g.name]));
    const [shown] = await pool.execute('SELECT guild_id, problem FROM destiny_links WHERE user_id = ? AND left_at IS NULL', [user.id]);
    const has = new Set(shown.map((r) => String(r.guild_id)));
    const ids = [...new Set([...names.keys(), ...has])];
    if (!ids.length) return [];
    const [on] = await pool.query('SELECT guild_id FROM destiny_settings WHERE enabled = 1 AND guild_id IN (?)', [ids]);
    const active = new Set(on.map((r) => String(r.guild_id)));
    return ids.filter((id) => has.has(id) || active.has(id)).map((id) => ({ id, name: names.get(id) || 'A server you are not in', shown: has.has(id), moved: shown.some((r) => String(r.guild_id) === id && r.problem === 'moved') })).sort((a, b) => a.name.localeCompare(b.name));
}

export function createLinkBungieRouter({ isMember = inServer, limits = true } = {}) {
    const router = express.Router();
    const form = express.urlencoded({ extended: false, limit: '8kb' });
    const limit = limits ? rateLimit({ windowMs: 10 * 60_000, limit: 40, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `bungie:${req.user?.id || req.ip}`, message: 'Too many tries. Wait a few minutes.' }) : (req, res, next) => next();
    const signedIn = (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (req.isAuthenticated?.() && req.user?.id) return next();
        const guild = SERVER.test(String(req.query.guild || '')) ? `?guild=${req.query.guild}` : '';
        return res.redirect(`/auth/discord?returnTo=${encodeURIComponent(PAGE + guild)}`);
    };
    const save = (req) => new Promise((resolve, reject) => { req.session.save((err) => (err ? reject(err) : resolve())); });
    /** Back to the page with a sentence, which the session carries: nothing about the person is in an address. */
    async function back(req, res, ok, text) {
        req.session.bungieNote = { ok, text };
        await save(req);
        res.redirect(303, PAGE);
    }
    const sentence = (err, what) => {
        if (err instanceof BungieError) return err.message;
        if (notReady(err)) return NOT_READY;
        logger.error(`[LinkBungie] ${what}`, { error: err.message });
        return 'That did not work. Try again in a minute.';
    };

    let burned = { minute: 0, n: 0 };
    /** Use a code up that we are not going to use. */
    function useUp(code) {
        const minute = Math.floor(Date.now() / 60_000);
        if (burned.minute !== minute) burned = { minute, n: 0 };
        if (/^[\w.~+/=-]{1,500}$/.test(code) && burned.n++ < BURNS) burnCode(code).catch(() => { /* it was worth nothing already */ });
    }
    const one = (v) => (typeof v === 'string' ? v : '');
    /** What goes wrong before there is an answer (the session cannot be saved, say) ends in a page, not in a request that hangs. */
    const safely = (run) => async (req, res) => {
        try { await run(req, res); } catch (err) {
            logger.error('[LinkBungie] a request failed', { error: err.message });
            if (!res.headersSent) res.status(500).render('error-tailwind', { user: req.user, error: 'That did not work, and nothing was linked. Try again in a minute.' });
        }
    };

    router.get('/link/bungie', signedIn, async (req, res) => {
        // The form that starts the sign-in is answered with a redirect to Bungie, and the browser holds that against the page's form-action.
        const csp = res.getHeader('Content-Security-Policy');
        if (typeof csp === 'string') res.setHeader('Content-Security-Policy', csp.replace(/(^|;)(\s*)form-action /, '$1$2form-action https://www.bungie.net '));
        const note = req.session.bungieNote || null;
        delete req.session.bungieNote;
        const from = SERVER.test(String(req.query.guild || '')) ? String(req.query.guild) : null;
        try {
            const [account, servers] = [await accountOfMember(req.user.id), await serversOf(req.user)];
            return res.render('link-bungie', { user: req.user, note, account, servers, canSignIn: canSignIn(), from: servers.find((s) => s.id === from) || null });
        } catch (err) {
            if (notReady(err)) return res.status(503).render('error-tailwind', { user: req.user, error: NOT_READY });
            logger.error('[LinkBungie] the page could not be drawn', { error: err.message });
            return res.status(500).render('error-tailwind', { user: req.user, error: 'This page could not be loaded. Try again in a minute.' });
        }
    });

    router.post('/link/bungie/start', signedIn, limit, form, safely(async (req, res) => {
        if (!canSignIn()) return back(req, res, false, 'Signing in with Bungie is not set up on this site yet.');
        const state = crypto.randomBytes(32).toString('base64url');
        const guildId = SERVER.test(one(req.body?.guild)) ? req.body.guild : null;
        req.session.bungieLink = { state, userId: String(req.user.id), guildId, at: Date.now() };
        await save(req);
        return res.redirect(303, authorizeUrl(state));
    }));

    // Not signed in here: whoever that is, the code in the address is worth nothing to them, and nothing to a reader of the log afterwards.
    const signedInOrUsedUp = (req, res, next) => {
        if (!req.user?.id && one(req.query.code)) useUp(one(req.query.code));
        return signedIn(req, res, next);
    };
    router.get('/link/bungie/callback', limit, signedInOrUsedUp, safely(async (req, res) => {
        const [state, code] = [one(req.query.state), one(req.query.code)];
        const pending = req.session.bungieLink;
        delete req.session.bungieLink;
        try { await save(req); } catch (err) { useUp(code); throw err; }   // used up before anything is asked of Bungie, whatever happens next
        if (!pending || !state || pending.state !== state || Date.now() - pending.at > STATE_MS || pending.userId !== String(req.user.id)) {
            useUp(code);
            return back(req, res, false, 'This sign-in took too long, was used already, or was started somewhere else. Nothing was linked. Start again here.');
        }
        if (req.query.error) return back(req, res, false, req.query.error === 'access_denied' ? 'You cancelled at Bungie. Nothing was linked.' : 'Bungie did not finish the sign-in. Try again later.');
        if (!code || code.length > 500) return back(req, res, false, 'Bungie did not send the sign-in back. Start again.');
        try {
            const who = await whoSignedIn(code);
            const lost = await confirmAccount(req.user.id, who);
            logger.info(`[LinkBungie] ${req.user.id} confirmed a Bungie account${lost ? `; ${lost} link(s) of other people to it are gone` : ''}`);
            let where = 'Choose below where it is shown.';
            if (pending.guildId && await isMember(pending.guildId, req.user.id)) {
                await linkMember(pending.guildId, req.user.id);
                linkOf(pending.guildId, req.user.id).then((row) => row && readAccount(row)).catch(() => { /* the next run reads it */ });
                where = 'It is shown in the server you came from. You can close this page.';
            }
            return await back(req, res, true, `${who.name} is confirmed as yours. ${where}`);
        } catch (err) {
            return back(req, res, false, sentence(err, 'the sign-in could not be finished'));
        }
    }));

    router.post('/link/bungie/servers', signedIn, limit, form, safely(async (req, res) => {
        const guildId = String(req.body?.guild || '');
        try {
            if (!SERVER.test(guildId)) return await back(req, res, false, 'Choose one of your servers.');
            if (req.body?.show !== '1') {
                await unlinkMember(guildId, req.user.id);
                return await back(req, res, true, 'That server no longer shows your account, and your numbers there are deleted. A role your clan gave you there is taken back within half an hour.');
            }
            const known = (await serversOf(req.user)).some((s) => s.id === guildId);
            if (!known || !await isMember(guildId, req.user.id)) return await back(req, res, false, 'You are not in that server, or it does not use Destiny 2.');
            await linkMember(guildId, req.user.id);
            linkOf(guildId, req.user.id).then((row) => row && readAccount(row)).catch(() => { /* the next run reads it */ });
            return await back(req, res, true, 'Your account is shown in that server now.');
        } catch (err) { return back(req, res, false, sentence(err, 'a server could not be changed')); }
    }));

    router.post('/link/bungie/remove', signedIn, limit, form, safely(async (req, res) => {
        try {
            await forgetAccount(req.user.id);
            return await back(req, res, true, 'Removed. No server knows your Bungie account any more, and your numbers are deleted. Roles your clan gave you are taken back within half an hour.');
        } catch (err) { return back(req, res, false, sentence(err, 'an account could not be removed')); }
    }));
    return router;
}

export default createLinkBungieRouter();
