/**
 * The AI DJ's lists on the AI DJ page: presets, what it never plays, and favourites. Saved by core/dj-library.js, which
 * /music settings djpreset, djblock and djfavorite use too. The parent router lets in the server's staff only (apiCheckGuildAdmin).
 *   GET    /api/guilds/:guildId/dj-library              { presets, blocked, favorites }
 *   POST   /api/guilds/:guildId/dj-library/presets      { name, description, prompt, song, artist, genre, playlistLink }
 *   POST   /api/guilds/:guildId/dj-library/blocked      { type: song or artist, title, artist, reason }
 *   POST   /api/guilds/:guildId/dj-library/favorites    { title, artist, weight }
 *   DELETE /api/guilds/:guildId/dj-library/<list>/:id
 * A change answers { success, message }, or { error } with one plain sentence.
 */
import express from 'express';
import logger from '../../../../utils/logger.js';
import lib from '../../../../core/dj-library.js';

const router = express.Router({ mergeParams: true });
const text = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
const entryName = (e) => (e.type === 'artist' ? `everything by ${e.artist}` : `"${e.title}"${e.artist ? ` by ${e.artist}` : ''}`);
const songName = (r) => `"${r.song_title}" by ${r.artist}`;

/** One list: what the page gets of an entry, how it is saved, and how it is taken off. summary: for Recent changes. */
const LISTS = {
    presets: {
        load: lib.loadPresets, name: (p) => p.name, show: (p) => ({ id: p.id, name: p.name, description: p.description || '', used: Number(p.times_used) || 0, ...p.cfg }),
        async add(guildId, body, userId) {
            const r = await lib.savePreset(guildId, Object.fromEntries(['name', 'description', 'prompt', 'song', 'artist', 'genre', 'playlistLink'].map((k) => [k, text(body[k])])), userId);
            return r.error ? r : { message: `${r.updated ? 'Changed' : 'Saved'} ${r.name}.`, summary: `${r.updated ? 'Changed' : 'Added'} the AI DJ preset ${r.name}` };
        },
        remove: lib.deletePreset, removed: (name) => `Removed the AI DJ preset ${name}`,
    },
    blocked: {
        load: lib.loadBlocklist, name: entryName, show: (e) => ({ id: e.id, name: e.type === 'artist' ? e.artist : e.title, type: e.type, artist: e.type === 'artist' ? '' : e.artist, reason: e.reason || '' }),
        async add(guildId, body, userId) {
            const r = await lib.block(guildId, { type: text(body.type), title: text(body.title), artist: text(body.artist), reason: text(body.reason) || null }, userId);
            if (r.error) return r;
            const name = entryName(r.entry);
            return { message: r.added ? `Added ${name}.` : 'That was on the list already.', summary: `${r.added ? 'Added' : 'Changed'} ${name} in what the AI DJ never plays` };
        },
        remove: lib.unblock, removed: (name) => `Removed ${name} from what the AI DJ never plays`,
    },
    favorites: {
        load: lib.loadFavorites, name: songName, show: (r) => ({ id: r.id, name: r.song_title, artist: r.artist, weight: Number(r.priority) || 1 }),
        async add(guildId, body, userId) {
            const r = await lib.addFavorite(guildId, { title: text(body.title), artist: text(body.artist), weight: body.weight === '' ? 1 : body.weight }, userId);
            if (r.error) return r;
            const name = songName({ song_title: r.title, artist: r.artist });
            return { message: `${r.added ? 'Added' : 'Changed'} ${name}.`, summary: `${r.added ? 'Added' : 'Changed'} ${name} in the AI DJ favourites` };
        },
        remove: lib.removeFavorite, removed: (name) => `Removed ${name} from the AI DJ favourites`,
    },
};

/** Answers for the routes below; an error becomes one plain sentence. */
const handle = (what, fn) => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try { await fn(req, res, LISTS[req.params.list]); }
    catch (error) {
        logger.error(`[DJ library API] ${what} failed`, { guildId: req.params.guildId, error: error.message });
        res.status(500).json({ error: `Could not ${what}. Try again in a minute.` });
    }
};

router.get('/', handle('load the lists', async (req, res) => {
    const all = await Promise.all(Object.entries(LISTS).map(async ([key, list]) => [key, (await list.load(req.params.guildId)).map(list.show)]));
    res.json(Object.fromEntries(all));
}));

router.post('/:list(presets|blocked|favorites)', handle('save that', async (req, res, list) => {
    const { error, message, summary } = await list.add(req.params.guildId, req.body ?? {}, req.user.id);
    if (error) return res.status(400).json({ error });
    res.locals.changeSummary = summary;
    res.json({ success: true, message });
}));

router.delete('/:list(presets|blocked|favorites)/:id(\\d+)', handle('remove that', async (req, res, list) => {
    const id = Number(req.params.id), entry = (await list.load(req.params.guildId)).find((e) => e.id === id);
    if (!entry || !await list.remove(req.params.guildId, { id })) return res.status(404).json({ error: 'That is no longer on the list. Somebody else has removed it.' });
    res.locals.changeSummary = list.removed(list.name(entry));
    res.json({ success: true, message: 'Removed.' });
}));

export default router;
