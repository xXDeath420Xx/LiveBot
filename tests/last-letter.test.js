import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { initState, normalize, validateMove } from '../core/games/last-letter.js';

test('normalize: exactly one word, letters only, lowercased', () => {
  assert.equal(normalize('Bear'), 'bear');
  assert.equal(normalize('  rope! '), 'rope');
  assert.equal(normalize('**Ice-cream**'), 'icecream');
  assert.equal(normalize("don't"), 'dont');
  assert.equal(normalize('123'), '');
  assert.equal(normalize('rope! please'), '');
  assert.equal(normalize(''), '');
});

// A move is taken away from the scam, word filter and spam checks (events/messageCreate.js returns after the game), so a
// link or a sentence behind a real word must not be one, also not when the dictionary could not be loaded.
test('a message with anything after or in the word is not a move', () => {
  for (const text of ['apple https://free-nitro.example/claim everyone', 'apple pie', 'https://free-nitro.example', 'discord.gg/abc',
    'free-nitro.example', 'apple\nhttps://free-nitro.example', '[apple](https://free-nitro.example)', '<@100000000000000001>', 'apple@everyone', 'word1']) {
    for (const requireDictionary of [true, false]) {
      const r = validateMove(text, initState(), { requireDictionary });
      assert.deepEqual([r.ok, r.reason], [false, 'empty'], `${text} (dictionary ${requireDictionary})`);
    }
  }
});

test('the game leaves such a message to moderation and does not react to it', async () => {
  const { default: handle } = await import('../core/games/last-letter-runtime.js');
  const did = [];
  const message = (content) => ({ content, author: { id: '100000000000000002' }, react: async (e) => { did.push(e); }, channel: { send: async (t) => { did.push(t); return { delete: async () => {} }; } } });
  const session = () => ({ id: 's', guildId: '100000000000000001', state: initState() });
  assert.equal(await handle(message('apple https://free-nitro.example/claim'), session()), false);
  assert.equal(await handle(message('that was a hard one'), session()), false);
  assert.deepEqual(did, []);
});

test('seed: any real word starts the chain', () => {
  const r = validateMove('bear', initState());
  assert.equal(r.ok, true);
  assert.equal(r.nextState.lastLetter, 'r');
  assert.equal(r.nextState.count, 1);
});

test('valid chain: first letter must match previous last letter', () => {
  let s = validateMove('bear', initState()).nextState;     // ends 'r'
  const good = validateMove('rope', s);                    // starts 'r'
  assert.equal(good.ok, true);
  assert.equal(good.nextState.lastLetter, 'e');
});

test('wrong letter is rejected with expected letter', () => {
  const s = validateMove('bear', initState()).nextState;   // ends 'r'
  const bad = validateMove('apple', s);                    // starts 'a'
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'wrong_letter');
  assert.equal(bad.expected, 'r');
});

test('non-word is rejected when dictionary required', () => {
  const bad = validateMove('zzzqq', initState());
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, 'not_a_word');
});

test('repeat word is rejected', () => {
  let s = validateMove('bear', initState()).nextState;     // ends 'r'
  s = validateMove('rope', s).nextState;                   // ends 'e'
  s = validateMove('echo', s).nextState;                   // ends 'o'
  s = validateMove('open', s).nextState;                   // ends 'n'
  s = validateMove('nadir', s).nextState;                  // ends 'r'
  const dup = validateMove('rope', s);                     // already used
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'repeat');
});

test('degraded mode accepts non-words if the letter rule holds', () => {
  const s = validateMove('bear', initState()).nextState;   // ends 'r'
  const r = validateMove('rxqz', s, { requireDictionary: false });
  assert.equal(r.ok, true);
  assert.equal(r.nextState.lastLetter, 'z');
});

test('used-set is capped at 500', () => {
  let s = initState();
  s.used = Array.from({ length: 500 }, (_, i) => 'w' + i);
  s.lastLetter = 'r';
  const r = validateMove('rope', s);
  assert.equal(r.ok, true);
  assert.equal(r.nextState.used.length, 500);
  assert.equal(r.nextState.used.includes('rope'), true);
  assert.equal(r.nextState.used.includes('w0'), false); // oldest dropped
});
