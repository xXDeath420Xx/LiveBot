import test from 'node:test';
import assert from 'node:assert/strict';
import { blankAnswer, blanksEnabled } from '../core/trivia-hint.js';
import { FEATURE_SPECS, defaultsFor } from '../core/feature-config-spec.js';

test('one underscore per letter, a wider gap between words', () => {
    assert.equal(blankAnswer('Paris'), '`_ _ _ _ _`');
    assert.equal(blankAnswer('Abraham Lincoln'), '`_ _ _ _ _ _ _   _ _ _ _ _ _ _`');
    assert.equal(blankAnswer('two words'), '`_ _ _   _ _ _ _ _`');
});

test('punctuation stays visible, digits and accents are blanked', () => {
    assert.equal(blankAnswer('Mr. T'), '`_ _ .   _`');
    assert.equal(blankAnswer("Rock 'n' Roll"), "`_ _ _ _   ' _ '   _ _ _ _`");
    assert.equal(blankAnswer('1984'), '`_ _ _ _`');
    assert.equal(blankAnswer('Café'), '`_ _ _ _`');
    assert.equal(blankAnswer('Jean-Luc'), '`_ _ _ _ - _ _ _`');
});

test('extra spaces collapse, a backtick cannot break the code span, empty gives nothing', () => {
    assert.equal(blankAnswer('  a   b  '), '`_   _`');
    assert.equal(blankAnswer('a`b'), "`_ ' _`");
    assert.equal(blankAnswer(''), null);
    assert.equal(blankAnswer(null), null);
    assert.equal(blankAnswer('   '), null);
});

test('a very long answer is cut so it fits an embed field', () => {
    const out = blankAnswer('word '.repeat(100));
    assert.ok(out.length <= 1024, String(out.length));
    assert.match(out, /…`$/);
});

test('the Arcade page switch is off unless a server turns it on', () => {
    const f = FEATURE_SPECS.arcade.fields.find(x => x.key === 'trivia_show_blanks');
    assert.equal(f.type, 'toggle');
    assert.equal(f.default, false);
    assert.equal(defaultsFor('arcade').trivia_show_blanks, false);
    assert.equal(blanksEnabled(undefined), false);
    assert.equal(blanksEnabled({}), false);
    assert.equal(blanksEnabled({ trivia_show_blanks: false }), false);
    assert.equal(blanksEnabled({ trivia_show_blanks: 0 }), false);
    assert.equal(blanksEnabled({ trivia_show_blanks: true }), true);
    assert.equal(blanksEnabled({ trivia_show_blanks: 1 }), true);
    assert.equal(blanksEnabled({ trivia_show_blanks: '1' }), true);
});

test('trivia only adds the hint when the setting is on', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../core/trivia-manager.js', import.meta.url), 'utf8');
    assert.match(src, /showBlanks: await showBlanksFor\(interaction\.guild\.id\)/);
    assert.match(src, /if \(game\.showBlanks\) \{\s*const hint = blankAnswer\(question\.correct_answer\);/);
});
