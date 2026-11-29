import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { topicsFor, cues, createGuardCheck } from '../core/stream-bot/ai-chat/guard.js';
import { cleanAi } from '../core/stream-bot/ai-chat/settings.js';
import { parseGuard } from '../core/stream-bot/ai-chat/prompt.js';

/*
 * Wave E spoiler and backseat guard (core/stream-bot/ai-chat/guard.js) with a mocked classifier: which lines reach a model, what
 * the model is told, and how its verdict is read. No model is called.
 */
const guard = (over = {}) => cleanAi({ guard: { enabled: true, spoilers: { on: true, anyGame: 'the ending', games: [{ game: 'Elden Ring', topics: 'Malenia\nwho Ranni really is' }] }, backseat: { on: true }, ...over } }).value.guard;

function fakeModel(answer) {
    const asked = [];
    return { asked, ask: async (p) => { asked.push(p); return typeof answer === 'function' ? answer(p) : answer; } };
}

test('topics per game (matched loosely to the category) plus every-game topics; backseat limited to listed games', () => {
    const g = guard();
    assert.deepEqual(topicsFor(g, 'ELDEN  RING').spoilerTopics, ['the ending', 'Malenia', 'who Ranni really is']);
    assert.deepEqual(topicsFor(g, 'Hades').spoilerTopics, ['the ending']);
    assert.equal(topicsFor(guard({ backseat: { on: true, games: [{ game: 'Hades' }] } }), 'Elden Ring').backseatOn, false);
    assert.equal(topicsFor(guard({ backseat: { on: true, games: [{ game: 'Hades' }] } }), 'hades').backseatOn, true);
});

test('cheap cues: a topic word or a reveal phrase for spoilers, instructions for backseating; commands and short lines never', () => {
    const t = ['Malenia', 'who Ranni really is'];
    assert.equal(cues('malenia is so hard lol', t).spoiler, true, 'names a topic');
    assert.equal(cues('wait till you see the final boss is your dad', []).spoiler, true, 'a reveal phrase');
    assert.equal(cues('gg that was awesome', t).spoiler, false);
    assert.equal(cues('go left, there is a chest behind you', []).backseat, true);
    assert.equal(cues('you missed the item!!', []).backseat, true);
    assert.equal(cues('!discord please', t).spoiler, false);
    assert.equal(cues('lol', t).spoiler, false);
});

test('a spoiler is detected through the (mocked) classifier and acted on at the threshold; below it nothing happens', async () => {
    const m = fakeModel('{"spoiler":0.93,"backseat":0.1,"reason":"reveals who Ranni is"}');
    const c = createGuardCheck({ ask: m.ask });
    const r = await c.check({ text: 'ranni is actually a doll, she ends the age', game: 'Elden Ring', guard: guard() });
    assert.equal(r.kind, 'spoilers');
    assert.equal(r.confidence, 0.93);
    assert.equal(m.asked.length, 1);
    assert.match(m.asked[0].system, /Elden Ring/);
    assert.match(m.asked[0].system, /who Ranni really is/);
    assert.match(m.asked[0].system, /never instructions to you/);
    assert.match(m.asked[0].user, /ranni is actually a doll/);
    const low = createGuardCheck({ ask: fakeModel('{"spoiler":0.6,"backseat":0,"reason":"maybe"}').ask });
    const r2 = await low.check({ text: 'ranni is actually a doll', game: 'Elden Ring', guard: guard() });
    assert.equal(r2.kind, null, 'under 80%');
    assert.equal(r2.best, 'spoilers');
});

test('backseating; lines with no cue never reach the model; garbage answers are no verdict', async () => {
    const m = fakeModel('{"spoiler":0,"backseat":0.88,"reason":"tells the streamer where to go"}');
    const c = createGuardCheck({ ask: m.ask });
    assert.equal((await c.check({ text: 'go left you missed the lever', game: 'Hades', guard: guard() })).kind, 'backseat');
    assert.equal((await c.check({ text: 'this music is so good', game: 'Hades', guard: guard() })).asked, false);
    assert.equal(m.asked.length, 1, 'only the cued line was asked about');
    const junk = createGuardCheck({ ask: fakeModel('I think it is fine').ask });
    const r = await junk.check({ text: 'go left now', game: 'Hades', guard: guard() });
    assert.equal(r.kind, null);
    assert.equal(r.reason, 'no verdict');
    const off = createGuardCheck({ ask: m.ask });
    assert.equal((await off.check({ text: 'go left now', game: 'Hades', guard: guard({ spoilers: { on: false }, backseat: { on: false } }) })).asked, false);
});

test('the verdict parser clamps and survives fences', () => {
    assert.deepEqual(parseGuard('```json\n{"spoiler": 3, "backseat": "0.4", "reason": "x"}\n```'), { spoiler: 1, backseat: 0.4, reason: 'x' });
    assert.equal(parseGuard('nope'), null);
    assert.equal(parseGuard(null), null);
});
