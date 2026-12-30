/*
 * An uploaded or pasted list of commands is read in the bot's own process, so the time has to stay in proportion to its size: one long line of
 * brackets took 44 seconds, and many lines took more than a minute. The limits are far above what a slow machine needs and far below that.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTypedList, isTypedList, LIST_MAX } from '../core/stream-bot/import/typed-list.js';
import { readUpload } from '../core/stream-bot/import/index.js';
import { translateNightbot, translateStreamElements, translateFirebot } from '../core/stream-bot/import/variables.js';
import { bracketPairs, validateTemplate } from '../core/custom-command-vars.js';

const fill = (unit, n) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
const within = (limit, what, fn) => {
    const t = performance.now();
    fn();
    const ms = Math.round(performance.now() - t);
    assert.ok(ms < limit, `${ms} ms for ${what}`);
};
const UNITS = ['$(', '${', '{', '<a', '{a:', '{getcount ', '{choice:', '!b, '];

test('one line as long as a list may be', () => {
    for (const unit of UNITS) for (const start of ['!a = ', 'every 20 minutes = ', '']) within(6000, `${start}${unit}`, () => parseTypedList(start + fill(unit, LIST_MAX - 40)));
    within(6000, 'spaces', () => { const s = `every 20${' '.repeat(LIST_MAX - 40)}x`; isTypedList(s); parseTypedList(s); });
});

test('a whole list of lines as long as a reply may be', () => {
    for (const unit of [...UNITS, '{getcount' + ' '.repeat(1900)]) {
        const lines = Array.from({ length: 500 }, (_, i) => `!c${i} = ${fill(unit, 2000)}`).join('\n');
        within(15000, `500 lines of ${unit.slice(0, 12)}`, () => parseTypedList(lines));
    }
});

test('a table with a cell full of names', () => {
    within(6000, 'aliases', () => parseTypedList(`command,message,aliases\nhi,Hello,"${Array.from({ length: 120000 }, (_, i) => `a${i}`).join(' ')}"`));
});

test('the readers of the other bots do not search the rest of a text for every bracket', () => {
    for (const [name, fn, unit] of [['Nightbot', translateNightbot, '$('], ['StreamElements', translateStreamElements, '${'], ['Firebot', translateFirebot, '$a['], ['the editor', validateTemplate, '{']]) {
        within(5000, name, () => fn(fill(unit, 300_000)));
    }
});

test('a list above the limit is refused with its reason, and is not taken for one by itself', async () => {
    const s = `!a = b\n${'#\n'.repeat(LIST_MAX / 2)}`;
    assert.equal(isTypedList(s), false);
    await assert.rejects(readUpload({ buffer: Buffer.from(`${s}!c = d`), as: 'list' }), (e) => /1 MB/.test(e.message));
});

test('a reply above 2,000 characters is cut, and the preview says so', () => {
    const b = parseTypedList(`!long = ${'x'.repeat(2500)}\nevery 5 minutes = ${'y'.repeat(2500)}\n!short = Hi $(user)`);
    const [long, short] = b.commands;
    assert.equal(long.actions[0].text.length, 2000);
    assert.ok(long.notes.some((n) => /first 2000 characters/.test(n)));
    assert.equal(b.timers[0].actions[0].text.length, 2000);
    assert.ok(b.timers[0].notes.some((n) => /first 2000 characters/.test(n)));
    assert.ok(!short.notes.some((n) => /characters/.test(n)));
});

test('brackets are paired as before: nested ones, and those nobody closes or opens', () => {
    assert.deepEqual([...bracketPairs('(a(b)c)', '(', ')')], [6, -1, 4, -1, -1, -1, -1]);
    assert.deepEqual([...bracketPairs(')((x)', '(', ')')], [-1, -1, 4, -1, -1]);
    assert.equal(translateNightbot('$(oops $(user) hi').text, '$(oops {user.name} hi');
});
