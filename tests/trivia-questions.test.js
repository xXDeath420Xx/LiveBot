/* A trivia game's questions (core/trivia-questions.js): no cannabis where a server has it off, the server's own first, Open Trivia DB in batches. */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTriviaQuestions } from '../core/trivia-questions.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWN = [{ question: 'own 1', guild_id: 'A', category: 'history', difficulty: 'easy' }], BANK = Array.from({ length: 9 }, (_, i) => ({ question: `bank ${i}`, guild_id: null, category: 'history', difficulty: 'easy' }));
const db = { execute: async (sql, p) => { const own = sql.includes('guild_id = ?'); const n = Number(p.at(-1)); const f = p.slice(own ? 1 : 0, -1); return [(own ? OWN.filter((q) => q.guild_id === p[0]) : BANK).filter((q) => f.every((x) => x === q.category || x === q.difficulty)).slice(0, n)]; } };
const source = (log, { max = 50, down = 0 } = {}) => async (o) => { log.push(o); if (down-- > 0) throw new Error('429'); if (o.amount > max) throw new Error('OpenTDB API Error: Code 1'); return Array.from({ length: o.amount }, (_, i) => ({ question: `open ${log.length}-${i}`, correct_answer: 'a', incorrect_answers: ['b', 'c', 'd'], difficulty: 'hard' })); };
const make = (o = {}) => { const log = []; return { log, pick: createTriviaQuestions({ db, fetch: source(log, o), isOn: async (f, g) => f === 'cannabis' && g === 'ON', wait: async () => {} }) }; };
const kinds = (list) => list.map((q) => q.question.split(' ')[0]).sort();

test('the built-in cannabis questions are used only where cannabis is on, and only for Random', async () => {
    const { pick } = make();
    assert.deepEqual(kinds(await pick({ guildId: 'B', count: 4 })), ['open', 'open', 'open', 'open']);
    assert.deepEqual(kinds(await pick({ guildId: 'ON', count: 4 })), ['bank', 'bank', 'open', 'open']);
    assert.deepEqual(kinds(await pick({ guildId: 'ON', category: 'history', count: 2 })), ['open', 'open']);
});

test('the server\'s own questions come first and nobody else sees them', async () => {
    const { pick } = make();
    assert.deepEqual(kinds(await pick({ guildId: 'A', category: 'history', count: 3 })), ['open', 'open', 'own']);
    assert.ok(!kinds(await pick({ guildId: 'B', category: 'history', count: 5 })).includes('own'));
    const [q] = (await pick({ guildId: 'B', count: 1 })); assert.deepEqual([q.points_value, JSON.parse(q.incorrect_answers).length], [30, 3]);
});

test('Open Trivia DB is asked for 50 at a time and the rest are kept; a refusal is tried once more, smaller', async () => {
    const a = make(); await a.pick({ guildId: 'B', count: 20 }); await a.pick({ guildId: 'B', count: 20 }); assert.deepEqual(a.log.map((o) => o.amount), [50]);
    const few = make({ max: 12 }); assert.equal((await few.pick({ guildId: 'B', category: 'art', count: 10 })).length, 10); assert.deepEqual(few.log.map((o) => o.amount), [50, 10]);
    const down = make({ down: 9 }); assert.deepEqual(await down.pick({ guildId: 'B', count: 5 }), []);
});

test('/cannabis trivia never shows a question another server wrote', () => {
    assert.match(fs.readFileSync(path.join(root, 'commands/community/cannabis.js'), 'utf8'), /FROM trivia_questions WHERE guild_id IS NULL ORDER BY RAND\(\)/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'core/trivia-manager.js'), 'utf8'), /guild_id IS NULL OR guild_id/);
});
