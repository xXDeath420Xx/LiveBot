/*
 * The web player: a page for the members of a server (views/music-player.ejs, /js/music-player.js).
 *
 *   GET    /player/:guildId                                 the page
 *   GET    /api/player/:guildId/state?songs=100             what plays, the queue, and what this member may do
 *   POST   /api/player/:guildId/do             { action, … }  a button: core/music-web.js ACTIONS
 *   GET    /api/player/:guildId/search?q=&from=youtube      songs to choose from
 *   GET    /api/player/:guildId/lyrics                      of the song that plays
 *   GET    /api/player/:guildId/mine                        your playlists in this server, and songs you asked for in it
 *   POST   /api/player/:guildId/playlists      { name }
 *   GET    /api/player/:guildId/playlists/:id               with its songs
 *   POST   /api/player/:guildId/playlists/:id  { name }     rename
 *   DELETE /api/player/:guildId/playlists/:id
 *   POST   /api/player/:guildId/playlists/:id/songs         { song: { title, url, … } } or { link }
 *   DELETE /api/player/:guildId/playlists/:id/songs/:index?url=
 *
 * Who may see and do what is decided where the music is, in the process of the server's bot (core/music-web.js). Changes are
 * announced over the live socket (dashboard/socket/handlers/music.js). Writes need the CSRF token (global middleware).
 */
import express from 'express';
import rateLimit from 'express-rate-limit';
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { webPlayerOn } from '../../utils/music_helpers.js';
import { askMusic } from '../../core/music-web.js';
import { unescapeMarkdown } from '../../core/music-queue-snapshot.js';
import { listPlaylists, getPlaylist, createPlaylist, renamePlaylist, deletePlaylist, addToPlaylist, removeFromPlaylist, PlaylistError } from '../../core/music-playlists.js';

const SNOWFLAKE = /^\d{17,20}$/;
/** Why there is nothing to see: status and text. */
export const CLOSED = {
    gone: [404, 'The bot is not in this server.'],
    member: [403, 'This page is for members of the server. If you are one, sign in with the Discord account that is in it.'],
    off: [403, 'The web player is not switched on in this server. An admin can switch it on under Music on the dashboard.'],
    starting: [503, 'The music is still starting. This page tries again by itself.'],
    away: [503, 'The bot is restarting. This page tries again by itself.'],
};
const plain = (text) => unescapeMarkdown(text).replace(/\*\*/g, '');
/** Administrator or Manage Server at sign-in: only decides whether the page links to the setting. */
const manages = (g) => { try { return g?.owner === true || (BigInt(g?.permissions ?? 0) & 0x28n) !== 0n; } catch { return false; } };

/** Songs somebody asked for in a server, each once, the latest first (core/music-play-log.js). */
export async function askedFor(guildId, userId, db = pool) {
    const [rows] = await db.execute(
        `SELECT MAX(id) AS last, MAX(title) AS title, MAX(author) AS author, url, MAX(duration_sec) AS seconds FROM music_play_log
          WHERE requester_id = ? AND guild_id = ? AND url LIKE 'http%' GROUP BY url ORDER BY last DESC LIMIT 50`, [userId, guildId]);
    return rows.map((r) => ({ title: unescapeMarkdown(r.title), author: r.author || '', url: r.url, seconds: Number(r.seconds) || 0 }));
}

export function createMusicPlayerRouter({ ask = askMusic, asked = askedFor } = {}) {
    const router = express.Router();
    const signedIn = (req) => !!(req.isAuthenticated?.() && req.user?.id);
    const atMost = (limit, name) => rateLimit({ windowMs: 60_000, limit, standardHeaders: true, legacyHeaders: false, keyGenerator: (req) => `player:${name}:${req.user?.id || 'anon'}`, message: { error: 'That was a lot at once. Wait a minute and try again.' } });
    const lookups = atMost(30, 'lookups');   // each keeps our music service, or another site, busy for seconds
    const music = async (req, method, more = {}) => {
        const answer = await ask(method, { ...more, guildId: req.params.guildId, userId: String(req.user.id) }).catch((err) => {
            logger.warn(`[WebPlayer] ${method} got no answer: ${err.message}`);
            return { closed: 'away' };
        });
        return answer;
    };
    const closed = (res, why) => { const [status, error] = CLOSED[why] ?? CLOSED.away; return res.status(status).json({ closed: why, error }); };

    router.get('/player/:guildId', async (req, res, next) => {
        const { guildId } = req.params;
        if (!SNOWFLAKE.test(guildId)) return next();
        if (!signedIn(req)) return res.redirect('/auth/discord?returnTo=' + encodeURIComponent(`/player/${guildId}`));
        const state = await music(req, 'state');
        const why = state.closed ? CLOSED[state.closed] ?? CLOSED.away : null;
        return res.status(why?.[0] ?? 200).set('Cache-Control', 'no-store').render('music-player', {
            user: req.user, guildId, state: state.closed ? null : state, closed: why?.[1] ?? null, retry: why?.[0] === 503,
            settingsUrl: manages((req.user.guilds || []).find((g) => String(g.id) === guildId)) ? `/manage/${guildId}?page=music#mu-web-title` : null,
        });
    });

    const api = express.Router({ mergeParams: true });
    router.use('/api/player/:guildId', api);
    api.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (!SNOWFLAKE.test(req.params.guildId)) return res.status(404).json({ error: 'There is no such server.' });
        return signedIn(req) ? next() : res.status(401).json({ error: 'You are signed out. Sign in again and reload the page.' });
    });
    api.use(atMost(240, 'all'));
    const handle = (fn) => async (req, res) => {
        try { await fn(req, res, String(req.params.guildId), String(req.user.id)); } catch (err) {
            if (err instanceof PlaylistError) return res.status(400).json({ error: plain(err.message) });
            logger.error('[WebPlayer] request failed', { path: req.path, error: err.message });
            if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Try again.' });
        }
    };
    const songs = (v) => Math.max(1, parseInt(v, 10) || 100);   // how much of the queue the page draws; "Show more" asks for more

    api.get('/state', handle(async (req, res) => {
        const state = await music(req, 'state', { songs: songs(req.query.songs) });
        return state.closed ? closed(res, state.closed) : res.json({ state });
    }));
    api.post('/do', (req, res, next) => (['add', 'playlist'].includes(req.body?.action) ? lookups(req, res, next) : next()), handle(async (req, res) => {
        const { action, id, to, paused, level, mode, query } = req.body ?? {};
        const answer = await music(req, 'do', { action: String(action ?? ''), id, to, paused, level, mode, query, songs: songs(req.body?.songs) });
        if (answer.closed) return closed(res, answer.closed);
        return res.json({ ok: !answer.refused, message: answer.refused ?? answer.message ?? null, state: answer.state });
    }));
    api.get('/search', lookups, handle(async (req, res) => {
        const answer = await music(req, 'search', { query: String(req.query.q ?? ''), from: req.query.from === 'youtube' ? 'youtube' : null });
        return answer.closed ? closed(res, answer.closed) : res.json(answer);
    }));

    api.get('/lyrics', lookups, handle(async (req, res) => {
        const answer = await music(req, 'lyrics');
        return answer.closed ? closed(res, answer.closed) : res.json(answer);
    }));

    // Playlists are the member's own rows; the bot's process only says whether they are a member here.
    const members = (fn) => handle(async (req, res, guildId, userId) => {
        const state = await music(req, 'state', { songs: 1 });
        return state.closed ? closed(res, state.closed) : fn(req, res, guildId, userId);
    });
    const listId = (req) => (/^\d{1,10}$/.test(req.params.id) ? Number(req.params.id) : -1);
    const short = (l) => ({ id: l.id, name: l.name, count: l.songs.length });

    api.get('/mine', members(async (req, res, guildId, userId) => {
        const [lists, before] = await Promise.all([listPlaylists(guildId, userId), asked(guildId, userId).catch((err) => { logger.warn(`[WebPlayer] no history: ${err.message}`); return []; })]);
        res.json({ playlists: lists.map(short), asked: before });
    }));
    api.post('/playlists', members(async (req, res, guildId, userId) => { res.json({ playlist: short(await createPlaylist(guildId, userId, req.body?.name)) }); }));
    api.get('/playlists/:id', members(async (req, res, guildId, userId) => { res.json({ playlist: await getPlaylist(guildId, userId, listId(req)) }); }));
    api.post('/playlists/:id', members(async (req, res, guildId, userId) => { res.json({ playlist: short(await renamePlaylist(guildId, userId, listId(req), req.body?.name)) }); }));
    api.delete('/playlists/:id', members(async (req, res, guildId, userId) => { res.json({ gone: await deletePlaylist(guildId, userId, listId(req)) }); }));
    api.post('/playlists/:id/songs', (req, res, next) => (req.body?.link ? lookups(req, res, next) : next()), members(async (req, res, guildId, userId) => {
        let add = req.body?.song ? [req.body.song] : [];
        const link = String(req.body?.link ?? '').trim();
        if (link) {
            if (!/^https?:\/\/\S+$/i.test(link)) throw new PlaylistError('Paste a link to a song or a playlist. It starts with https://');
            const answer = await music(req, 'search', { query: link });
            if (answer.closed) return closed(res, answer.closed);
            add = answer.songs;
            if (!add.length) throw new PlaylistError('Nothing was found behind that link.');
        }
        const { list, added, left } = await addToPlaylist(guildId, userId, listId(req), add);
        const what = added === 1 ? (add[0]?.title || 'One song') : `${added} songs`;
        return res.json({ playlist: short(list), message: `Saved to ${list.name}: ${what}.${left ? ` There was no room for ${left} more: this server allows ${list.songs.length} songs in a playlist.` : ''}` });
    }));
    api.delete('/playlists/:id/songs/:index', members(async (req, res, guildId, userId) => {
        const index = /^\d{1,6}$/.test(req.params.index) ? Number(req.params.index) : NaN;
        const { list, song } = await removeFromPlaylist(guildId, userId, listId(req), index, String(req.query.url || '') || null);
        res.json({ playlist: short(list), message: `Removed ${song.title}.` });
    }));
    return router;
}

/** The servers this person is in where the web player is on, for their start page: [{ id, name, icon }]. */
export async function playersOf(user, { db = pool, botManager = globalThis.botManager } = {}) {
    const known = new Map((user?.guilds || []).filter((g) => SNOWFLAKE.test(String(g?.id))).map((g) => [String(g.id), g]));
    if (!known.size) return [];
    const [rows] = await db.query('SELECT guild_id, enabled, web_player FROM music_config WHERE web_player = 1 AND guild_id IN (?)', [[...known.keys()]]);
    return rows.filter((r) => webPlayerOn(r) && botManager?.getClientForGuild?.(r.guild_id)?.guilds?.cache?.has(r.guild_id))
        .map(({ guild_id: id }) => ({ id, name: String(known.get(id).name || id), icon: known.get(id).icon || null }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
}

export default createMusicPlayerRouter();
