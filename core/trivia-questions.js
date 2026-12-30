/*
 * Where a trivia game's questions come from (core/trivia-manager.js, /arcade trivia start):
 *
 *   1. the server's own questions (the Trivia page), in the chosen category and difficulty;
 *   2. the built-in bank, which is about cannabis from the first question to the last: only where the server has switched
 *      cannabis features on, and only for "Random". Until 29 December 2026 every server got these;
 *   3. Open Trivia DB for the rest. It allows one request every five seconds, so 50 are fetched at a time and the ones left
 *      over are used by the next games.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { fetchQuestions } from '../utils/opentdb.js';
import { isFeatureOn } from './feature-config.js';

const MAX_KEPT = 500;
const shuffle = (list) => { for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } return list; };
export const POINTS = Object.freeze({ easy: 10, medium: 20, hard: 30 });

export function createTriviaQuestions({ db = pool, fetch = fetchQuestions, isOn = isFeatureOn, wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    const kept = new Map();          // "category|difficulty" -> questions not used yet

    async function fromBank(where, params, { category, difficulty, count }) {
        let sql = `SELECT * FROM trivia_questions WHERE ${where}`;
        const args = [...params];
        if (category !== 'random') { sql += ' AND category = ?'; args.push(category); }
        if (difficulty) { sql += ' AND difficulty = ?'; args.push(difficulty); }
        const [rows] = await db.execute(`${sql} ORDER BY RAND() LIMIT ?`, [...args, String(count)]);
        return rows;
    }

    async function ask(category, difficulty, amount) {
        const list = await fetch({ category, difficulty, amount, type: 'multiple' });
        return list.map((q) => ({
            question: q.question, correct_answer: q.correct_answer, incorrect_answers: JSON.stringify(q.incorrect_answers),
            category, difficulty: q.difficulty || difficulty || 'medium', points_value: POINTS[q.difficulty] || 20,
        }));
    }

    async function fromOpenTrivia(category, difficulty, count) {
        const key = `${category}|${difficulty || ''}`;
        const have = kept.get(key) || [];
        if (have.length < count) {
            // Fewer than 50 exist for some choices, and the service then sends nothing: ask for just what is needed.
            for (const amount of [50, count]) {
                try { have.push(...await ask(category, difficulty, amount)); break; } catch (e) {
                    logger.warn(`[Trivia] Open Trivia DB: ${e.message}`, { category, difficulty, amount });
                    if (amount !== count) await wait(5200);
                }
            }
        }
        const taken = have.splice(0, count);
        kept.set(key, have.slice(0, MAX_KEPT));
        return taken;
    }

    /** Up to `count` questions for this server; fewer (or none) when nothing else can be had. */
    return async function pickQuestions({ guildId, category = 'random', difficulty = null, count = 5 }) {
        const want = { category, difficulty, count };
        const own = await fromBank('guild_id = ?', [guildId], want);
        const bank = category === 'random' && own.length < count && await isOn('cannabis', guildId) ? await fromBank('guild_id IS NULL', [], { ...want, count: Math.ceil((count - own.length) / 2) }) : [];
        const missing = count - own.length - bank.length;
        const rest = missing > 0 ? await fromOpenTrivia(category, difficulty, missing) : [];
        return shuffle([...own, ...bank, ...rest]).slice(0, count);
    };
}

export const pickQuestions = createTriviaQuestions();
export default { pickQuestions, createTriviaQuestions, POINTS };
