/**
 * Last Letter rules (pure). state = { lastLetter: string|null, count: number, used: string[] }.
 * Each new word must be a real word, start with the previous word's last letter,
 * and not repeat a recently-used word. Dictionary check can be disabled (degraded mode).
 * Only a message that is one single word is a move: the runtime takes a move away from the scam,
 * word filter and spam checks, so a sentence or a link behind a word must never count as one.
 */
import * as wordBank from '../word-bank.js';

const USED_CAP = 500;

export function initState() { return { lastLetter: null, count: 0, used: [] }; }

// A move is a message that is exactly one word: letters, apostrophes and hyphens, with punctuation or bold/italic marks
// around it at most ("Rope!", "**ice-cream**"). Anything else is somebody talking, or a link, and is not a move.
const ONE_WORD = /^[*_~"'“”‘’(]*([a-z][a-z'’-]*)[*_~"'“”‘’).,!?;:…]*$/i;

/** The word a message plays, letters only and in lower case; '' when the message is not exactly one word. */
export function normalize(content) {
  const m = ONE_WORD.exec(String(content ?? '').trim());
  return m ? m[1].toLowerCase().replace(/[^a-z]/g, '') : '';
}

export function validateMove(content, state, opts = {}) {
  const requireDictionary = opts.requireDictionary !== false;
  const word = normalize(content);
  if (!word) return { ok: false, reason: 'empty' };
  if (requireDictionary && !wordBank.isWord(word)) return { ok: false, reason: 'not_a_word' };
  if (state.lastLetter && word[0] !== state.lastLetter) {
    return { ok: false, reason: 'wrong_letter', expected: state.lastLetter };
  }
  if (state.used.includes(word)) return { ok: false, reason: 'repeat' };
  const used = [...state.used, word].slice(-USED_CAP);
  const nextState = { lastLetter: word[word.length - 1], count: state.count + 1, used };
  return { ok: true, word, nextState };
}
