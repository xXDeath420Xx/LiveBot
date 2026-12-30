/*
 * POST /manage/:guildId/quiz-songs/add and /delete: the server's own songs for the music quiz, on the LFG & Music Quiz page
 * (views/partials/manage/_quiz-songs.ejs). core/music-quiz-songs.js reads the lines and has the list.
 */
import logger from '../../utils/logger.js';
import { parseSongs, quizSongs } from '../../core/music-quiz-songs.js';
import { recordChange } from '../../core/dashboard-changes.js';

const songsWord = (n) => `${n} song${n === 1 ? '' : 's'}`;
const quote = (lines) => lines.slice(0, 3).map((l) => `"${l.length > 60 ? `${l.slice(0, 60)}...` : l}"`).join(', ') + (lines.length > 3 ? ` and ${lines.length - 3} more` : '');

export function registerQuizSongRoutes(app, { checkAuth, checkGuildAdmin, songs = quizSongs, record = recordChange }) {
    const route = (what, act) => app.post(`/manage/:guildId/quiz-songs/${what}`, checkAuth, checkGuildAdmin, async (req, res) => {
        const { guildId } = req.params;
        const answer = (ok, text) => (req.xhr
            ? res.status(ok ? 200 : 400).json(ok ? { success: true, message: text } : { success: false, error: text })
            : res.redirect(`/manage/${guildId}?page=arcade&${ok ? 'success' : 'error'}=${encodeURIComponent(text)}`));
        const changed = async (summary) => {
            res.locals.changeLogged = true;            // the middleware's own row would not say which
            await record({ guildId, user: req.user, page: 'arcade', method: 'POST', route: `form quiz-songs/${what}`, summary });
        };
        try {
            await act({ guildId, body: req.body || {}, answer, changed });
        } catch (error) {
            logger.error(`[QuizSongs] ${what} failed in ${guildId}: ${error.message}`);
            answer(false, 'That could not be saved. Try again in a moment.');
        }
    });

    route('add', async ({ guildId, body, answer, changed }) => {
        const { songs: list, unread } = parseSongs(body.songs);
        if (!list.length) return answer(false, unread.length ? `Write each song as Artist - Title, for example Queen - Bohemian Rhapsody. Not understood: ${quote(unread)}.` : 'Write at least one song.');
        const { added, known } = await songs.add(guildId, list);
        if (added) await changed(`Added ${songsWord(added)} to the music quiz`);
        return answer(true, [added ? `Added ${songsWord(added)}.` : '', known ? `${songsWord(known)} on the list already.` : '', unread.length ? `Not understood: ${quote(unread)}.` : ''].filter(Boolean).join(' '));
    });

    route('delete', async ({ guildId, body, answer, changed }) => {
        const song = await songs.remove(guildId, body.songId);
        if (!song) return answer(false, 'That song is not on the list any more. Load the page again.');
        await changed(`Removed "${song.song}" by ${song.artist} from the music quiz`);
        return answer(true, `Removed "${song.song}".`);
    });
}

export default { registerQuizSongRoutes };
