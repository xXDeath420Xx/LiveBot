/**
 * The server's list of scam pictures — `/api/guilds/:guildId/scam-pictures` (Phishing links page, _scam-pictures.ejs).
 *
 *   GET                 the pictures on the list, and what happens to a copy
 *   POST                { message, label } the pictures of one message, by its link; or multipart: picture (a file), label
 *   DELETE /:id         one of this server's own; the ones every server has stay
 *
 * The same functions and the same right as /admin blocklist (core/image-blocklist.js): Administrator, asked of Discord at that moment. The
 * picture itself is never kept, only its fingerprint, so the list shows names and dates.
 */
import express from 'express';
import multer from 'multer';
import logger from '../../../../utils/logger.js';
import { addBlockedImage, blockPicturesOf, copiesText, listBlockedImages, removeBlockedImage } from '../../../../core/image-blocklist.js';
import { actorIn } from '../../../../core/staff-rights.js';
import { MAX_RESOLVE } from '../../../../core/user-display.js';
import { nameOf, resolvePeople } from '../../../../core/user-resolve.js';

const router = express.Router({ mergeParams: true });
const NEEDED = 'You need the Administrator permission in this server to change this list.';
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } }).single('picture');
const readUpload = (req, res, next) => upload(req, res, (err) => (err ? res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'That picture is over 8 MB.' : 'That file could not be read.' }) : next()));

const mayChange = async (req) => !!(await actorIn(req.guildObject, req.user.id))?.free;
const route = (run) => async (req, res) => {
    try { await run(req, res, req.guildObject); } catch (error) {
        logger.error(`[API scam-pictures] ${req.method} ${req.path} in ${req.guildObject?.id}: ${error.message}`, { stack: error.stack });
        if (!res.headersSent) res.status(503).json({ error: 'Discord or the database did not answer just now. Try again in a moment.' });
    }
};
const onlyAdmins = async (req, res, next) => ((await mayChange(req)) ? next() : res.status(403).json({ error: NEEDED }));

router.get('/', route(async (req, res, guild) => {
    const [rows, copies, can] = await Promise.all([listBlockedImages(guild.id), copiesText(guild.id), mayChange(req)]);
    const people = [...new Set(rows.map((r) => r.added_by).filter((id) => /^\d{17,20}$/.test(id ?? '')))].slice(0, MAX_RESOLVE);
    const { users } = await resolvePeople(guild, guild.client, people);
    res.json({
        canChange: can, why: can ? null : NEEDED, copies,
        pictures: rows.map((r) => ({
            id: r.id, label: r.label || null, at: r.created_at, shared: r.guild_id === '0',
            by: nameOf(users[r.added_by]), automatic: r.added_by === 'auto',
        })),
    });
}));

router.post('/', onlyAdmins, readUpload, route(async (req, res, guild) => {
    const label = String(req.body?.label ?? '').trim().slice(0, 200) || null;
    let out;
    if (req.file) {
        const r = /^image\//.test(req.file.mimetype || '') ? await addBlockedImage({ guildId: guild.id, data: req.file.buffer, label: label ?? req.file.originalname, addedBy: req.user.id }) : { ok: false, reason: 'that is not a picture' };
        out = { ok: r.ok, added: r.ok ? [r] : [], skipped: r.ok ? [] : [r.reason] };
    } else {
        out = await blockPicturesOf(guild, String(req.body?.message ?? '').trim(), { label, by: req.user });
        if (out.text) return res.status(400).json({ error: out.text });
        out.skipped = out.skipped.map((s) => s.reason);
    }
    if (!out.added.length) return res.status(400).json({ error: `Not added: ${[...new Set(out.skipped)].join('; ')}.` });
    const n = out.added.length;
    logger.info('[Blocklist] operator updated the scam-image blocklist', { guildId: guild.id, userId: req.user.id, added: n, skipped: out.skipped.length, source: 'dashboard' });
    res.locals.changeSummary = `Put ${n === 1 ? 'a picture' : `${n} pictures`} on the list of scam pictures${label ? `: ${label}` : ''}`;
    return res.json({ message: `${n === 1 ? 'The picture is' : `${n} pictures are`} on the list.${out.skipped.length ? ` ${out.skipped.length} left out: ${[...new Set(out.skipped)].join('; ')}.` : ''} ${await copiesText(guild.id)}` });
}));

router.delete('/:id', onlyAdmins, route(async (req, res, guild) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1 || !await removeBlockedImage(id, guild.id)) return res.status(404).json({ error: 'That picture is not on this server\'s own list. Load the page again.' });
    res.locals.changeSummary = `Took picture ${id} off the list of scam pictures`;
    return res.json({ message: 'It is off the list. Copies are not deleted any more.' });
}));

export default router;
