/*
 * /proxy (2026-12-28): the website side of /proxy (core/proxy) for someone signed in with Discord. Same store, so a change
 * here reaches the bot at once (cache bus).
 *
 *   GET  /proxy                     the page: front, members, settings, recent switches (sign-in button when signed out)
 *   POST /proxy/front               { front: [member id, …] }                     who is fronting now
 *   POST /proxy/members             add a member (multipart: name, brackets, pronouns, colour, description, avatar file)
 *   POST /proxy/members/:id         edit one (the same fields, plus remove_avatar)
 *   POST /proxy/members/:id/delete  { confirm: 'yes' }
 *   POST /proxy/system              { name, tag, autoproxy_mode, autoproxy_member_id, front_public }
 * Every POST is CSRF-checked by the global middleware and rate limited; each answers with a redirect and a flash.
 * Tested in tests/proxy-page.test.js.
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import logger from '../../utils/logger.js';
import * as realStore from '../../core/proxy/store.js';
import * as realAvatars from '../../core/proxy/avatars.js';
import { parseBrackets, bracketsLabel, frontText, cleanColor, AUTOPROXY_MODES } from '../../core/proxy/logic.js';

const LOG = '[ProxyPage]';
const SNOWFLAKE = /^\d{17,20}$/;

export function createProxyPageRouter({ store = realStore, avatars = realAvatars, limits = true } = {}) {
    const router = express.Router();
    const lim = limits
        ? rateLimit({ windowMs: 60 * 60_000, max: 240, standardHeaders: true, legacyHeaders: false, message: 'Too many changes. Wait a few minutes.' })
        : (req, res, next) => next();
    const form = express.urlencoded({ extended: true, limit: '16kb' });
    const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: avatars.AVATAR_MAX_BYTES, files: 1, fields: 20 } });
    const withFile = (req, res, next) => upload.single('avatar')(req, res, (err) => {
        if (err) { flash(req, { error: err.code === 'LIMIT_FILE_SIZE' ? 'That picture is over 8 MB.' : 'The upload did not work.' }); return res.redirect(303, '/proxy'); }
        return next();
    });
    const userOf = (req) => (SNOWFLAKE.test(String(req.user?.id || '')) ? String(req.user.id) : null);
    const flash = (req, value) => { if (req.session) req.session.proxyFlash = value; };
    const back = (res, hash = '') => res.redirect(303, `/proxy${hash}`);
    const words = (err) => (err?.code && err.message ? err.message : 'That did not save. Try again in a minute.');

    router.get('/proxy', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        const f = req.session?.proxyFlash || null;
        if (req.session) delete req.session.proxyFlash;
        const userId = userOf(req);
        const base = { user: req.user || null, signedIn: !!userId, message: f?.message || null, error: f?.error || null,
            system: null, members: [], fronters: [], switches: [], bracketsLabel, frontText, avatarUrl: avatars.avatarUrl, modes: AUTOPROXY_MODES };
        if (!userId) return res.render('proxy', base);
        try {
            const [system, members, fronters, switches] = await Promise.all([
                store.getSystem(userId), store.listMembers(userId), store.getFronters(userId), store.recentSwitches(userId, 15)]);
            return res.render('proxy', { ...base, system, members, fronters, switches });
        } catch (err) {
            logger.warn(`${LOG} read failed`, { error: err?.message });
            return res.render('proxy', { ...base, error: 'Your system could not be read just now. Try again in a minute.' });
        }
    });

    router.post('/proxy/front', lim, form, async (req, res) => {
        const userId = userOf(req);
        if (!userId) return back(res);
        const ids = [].concat(req.body?.front ?? []).map(Number).filter(Boolean);
        try {
            const f = await store.setFront(userId, ids);
            flash(req, { message: f.length ? `Fronting: ${frontText(f)}.` : 'Nobody is set at the front now.' });
        } catch (err) { flash(req, { error: words(err) }); }
        return back(res, '#front');
    });

    function memberFields(body, { partial }) {
        const out = {};
        const take = (k, col = k) => { if (body[k] !== undefined) out[col] = String(body[k]); };
        take('name'); take('display_name'); take('pronouns'); take('description');
        if (body.colour !== undefined) {
            const raw = String(body.colour).trim();
            if (raw && !cleanColor(raw)) throw Object.assign(new Error('A colour looks like #8b5cf6.'), { code: 'colour' });
            out.color = raw || null;
        }
        if (body.brackets !== undefined) {
            const raw = String(body.brackets).trim();
            if (!raw) { out.prefix = null; out.suffix = null; } else {
                const b = parseBrackets(raw);
                if (!b) throw Object.assign(new Error('Brackets need the word text where the message goes, such as [text] or A: text.'), { code: 'brackets' });
                out.prefix = b.prefix; out.suffix = b.suffix;
            }
        }
        if (!partial && !out.name) throw Object.assign(new Error('A member needs a name.'), { code: 'no_name' });
        return out;
    }

    router.post('/proxy/members', lim, withFile, async (req, res) => {
        const userId = userOf(req);
        if (!userId) return back(res);
        try {
            let m = await store.addMember(userId, memberFields(req.body || {}, { partial: false }));
            if (req.file?.buffer?.length) {
                try { m = await store.updateMember(userId, m.id, { avatar_file: await avatars.saveAvatarFromBuffer(userId, m.id, req.file.buffer) }); } catch (err) {
                    flash(req, { message: `Added ${m.name}, but not the picture: ${words(err)}` });
                    return back(res, `#m-${m.id}`);
                }
            }
            flash(req, { message: `Added ${m.name}.` });
            return back(res, `#m-${m.id}`);
        } catch (err) {
            flash(req, { error: words(err) });
            return back(res, '#add');
        }
    });

    router.post('/proxy/members/:id', lim, withFile, async (req, res) => {
        const userId = userOf(req);
        if (!userId) return back(res);
        try {
            const current = await store.findMember(userId, String(Number(req.params.id) || ''));
            if (!current) throw Object.assign(new Error('That member is not in your system.'), { code: 'not_found' });
            const patch = memberFields(req.body || {}, { partial: true });
            if (req.file?.buffer?.length) {
                patch.avatar_file = await avatars.saveAvatarFromBuffer(userId, current.id, req.file.buffer);
                if (current.avatar_file) await avatars.removeAvatarFile(current.avatar_file);
            } else if (req.body?.remove_avatar === 'yes' && current.avatar_file) {
                await avatars.removeAvatarFile(current.avatar_file);
                patch.avatar_file = null;
            }
            const m = await store.updateMember(userId, current.id, patch);
            flash(req, { message: `Saved ${m.name}.` });
            return back(res, `#m-${m.id}`);
        } catch (err) {
            flash(req, { error: words(err) });
            return back(res, `#m-${Number(req.params.id) || ''}`);
        }
    });

    router.post('/proxy/members/:id/delete', lim, form, async (req, res) => {
        const userId = userOf(req);
        if (!userId) return back(res);
        if (req.body?.confirm !== 'yes') { flash(req, { error: 'Tick the box to confirm removing them.' }); return back(res, `#m-${Number(req.params.id) || ''}`); }
        try {
            const m = await store.deleteMember(userId, String(Number(req.params.id) || ''));
            if (m.avatar_file) await avatars.removeAvatarFile(m.avatar_file);
            flash(req, { message: `Removed ${m.name}.` });
        } catch (err) { flash(req, { error: words(err) }); }
        return back(res, '#members');
    });

    router.post('/proxy/system', lim, form, async (req, res) => {
        const userId = userOf(req);
        if (!userId) return back(res);
        const b = req.body || {};
        const mode = AUTOPROXY_MODES.includes(b.autoproxy_mode) ? b.autoproxy_mode : 'off';
        try {
            const patch = { name: String(b.name ?? ''), tag: String(b.tag ?? ''), autoproxy_mode: mode, front_public: b.front_public === 'yes' };
            if (mode === 'member') {
                const m = await store.findMember(userId, String(Number(b.autoproxy_member_id) || ''));
                if (!m) throw Object.assign(new Error('Pick the member autoproxy should post as.'), { code: 'member' });
                patch.autoproxy_member_id = m.id;
            }
            await store.updateSystem(userId, patch);
            flash(req, { message: 'Saved your system settings.' });
        } catch (err) { flash(req, { error: words(err) }); }
        return back(res, '#settings');
    });

    return router;
}

export default createProxyPageRouter();
