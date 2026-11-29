import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { hasEmote, createFloodDetector, createComboTracker, normaliseWord, createWordVote, crossedTiers, tierView } from '../core/stream-bot/media/detectors.js';

/*
 * Wave D detectors (pure, in memory): the emote flood behind automatic clips (#51), emote combos for the emote rain (#28), the word
 * vote (#55) and goal tiers (#59).
 */

test('emote flood: N lines with a chosen emote from at least P viewers within T seconds; one person spamming is not enough', () => {
    let t = 0;
    const d = createFloodDetector({ now: () => t });
    const cfg = { emotes: ['PogChamp', 'KEKW'], count: 5, windowSec: 10, people: 3, cooldownMin: 3 };
    assert.equal(hasEmote('that was PogChamp', cfg.emotes), true);
    assert.equal(hasEmote('pogchamp', cfg.emotes), false, 'emote names are case-sensitive');
    assert.equal(hasEmote('PogChampion', cfg.emotes), false, 'whole words only');
    for (let i = 0; i < 6; i++) { t += 500; assert.equal(d.check('p1', cfg, { text: 'KEKW KEKW', login: 'spammer' }).fire, false, 'one viewer'); }
    const a = d.check('p1', cfg, { text: 'PogChamp', login: 'a' });
    assert.equal(a.fire, false, `people ${a.people}`);
    const b = d.check('p1', cfg, { text: 'KEKW', login: 'b' });
    assert.equal(b.fire, true, 'eight lines from three viewers');
    assert.equal(b.people, 3);
    t += 1000;
    for (const who of ['c', 'd', 'e', 'f', 'g', 'h']) assert.equal(d.check('p1', cfg, { text: 'PogChamp', login: who }).fire, false, 'cooldown');
    t += 3 * 60_000;
    for (const who of ['c', 'd', 'e', 'f']) d.check('p1', cfg, { text: 'PogChamp', login: who });
    assert.equal(d.check('p1', cfg, { text: 'PogChamp', login: 'z' }).fire, true, 'after three minutes it can fire again');
    assert.equal(d.check('p1', cfg, { text: 'hello chat', login: 'q' }).count, 0, 'lines without the emotes do not count');
    t += 3 * 60_000 + 1;
    for (let i = 0; i < 4; i++) { d.check('p2', cfg, { text: 'KEKW', login: `v${i}` }); t += 4000; }
    assert.equal(d.check('p2', cfg, { text: 'KEKW', login: 'v9' }).fire, false, 'older lines left the window');
    assert.equal(d.check('p3', { ...cfg, cooldownMin: 0 }, { text: 'KEKW', login: 'a' }).fire, false);
});

test('emote combo: the same emote N times within T seconds bursts once, then counts again', () => {
    let t = 0;
    const c = createComboTracker({ now: () => t });
    const hits = [];
    for (let i = 0; i < 7; i++) { t += 500; hits.push(c.add('o1', 'img/tw-emote/25', { count: 3, sec: 5 })); }
    assert.deepEqual(hits, [false, false, true, false, false, true, false]);
    t += 10_000;
    assert.equal(c.add('o1', 'img/tw-emote/25', { count: 3, sec: 5 }), false, 'old ones fell out of the window');
    assert.equal(c.add('o1', 'x', { count: 0, sec: 5 }), false, '0 turns it off');
});

test('word vote: first word or number, one vote per viewer (the latest counts), ignored words, commands skipped, auto end', () => {
    assert.equal(normaliseWord('Cozy vibes tonight'), 'cozy');
    assert.equal(normaliseWord('!words start'), null);
    assert.equal(normaliseWord('the end'), null, 'common words are left out');
    assert.equal(normaliseWord('a', { minLength: 2 }), null);
    assert.equal(normaliseWord('I pick 7 please', { mode: 'numbers' }), '7');
    assert.equal(normaliseWord('no number here', { mode: 'numbers' }), null);
    assert.equal(normaliseWord('Spooky!!!'), 'spooky');
    assert.equal(normaliseWord('banana', { ignore: ['banana'] }), null);

    let t = 0;
    const w = createWordVote({ now: () => t });
    assert.equal(w.add('p', { login: 'a', text: 'cozy' }), false, 'nothing counts before it starts');
    w.start('p', { seconds: 30, cfg: { mode: 'words', onePerViewer: true, minLength: 2, ignore: [] } });
    assert.equal(w.add('p', { login: 'a', text: 'cozy' }), true);
    assert.equal(w.add('p', { login: 'a', text: 'cozy again' }), false, 'the same word twice changes nothing');
    w.add('p', { login: 'b', text: 'spooky' });
    w.add('p', { login: 'c', text: 'spooky' });
    w.add('p', { login: 'a', text: 'chaos' });
    assert.deepEqual(w.top('p', 3), [{ word: 'spooky', count: 2 }, { word: 'chaos', count: 1 }], 'a changed vote moves');
    assert.equal(w.view('p').voters, 3);
    assert.deepEqual(w.due(), []);
    t += 31_000;
    assert.deepEqual(w.due(), ['p']);
    const r = w.stop('p');
    assert.equal(r.top[0].word, 'spooky');
    assert.equal(w.isOpen('p'), false);
    assert.equal(w.add('p', { login: 'd', text: 'spooky' }), false, 'closed');
    assert.equal(w.view('p').words.length, 2, 'the result stays on screen until cleared');
    w.clear('p');
    assert.deepEqual(w.view('p'), { open: false, words: [], voters: 0, endsAt: null });
    w.start('q', { cfg: { onePerViewer: false } });
    w.add('q', { login: 'a', text: 'hype' }); w.add('q', { login: 'a', text: 'hype' });
    assert.equal(w.top('q')[0].count, 2, 'every line counts when one vote per viewer is off');
});

test('goal tiers: the ones reached on the way up, once; a goal going down reaches nothing', () => {
    const tiers = [{ at: 25, label: 'Quarter' }, { at: 50, label: 'Half' }, { at: 100, label: 'Done' }];
    assert.deepEqual(crossedTiers(tiers, 10, 60).map((t) => t.label), ['Quarter', 'Half']);
    assert.deepEqual(crossedTiers(tiers, 50, 60), [], 'Half was already reached');
    assert.deepEqual(crossedTiers(tiers, 49.5, 50).map((t) => t.at), [50], 'exactly at the mark counts');
    assert.deepEqual(crossedTiers(tiers, 80, 20), []);
    assert.deepEqual(crossedTiers(tiers, 0, 0), []);
    assert.deepEqual(tierView(tiers, 50).map((t) => t.reached), [true, true, false]);
    assert.deepEqual(tierView(undefined, 1), []);
});
