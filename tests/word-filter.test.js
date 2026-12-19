import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanWarnMessage, compileFilter, findEntry, matchForms, MAX_WARN_MESSAGE, NATIVE_BLOCK_MESSAGE, nativeRuleSpec, parseEntries } from '../core/word-filter-logic.js';

/*
 * Filtered words: the matching rules. Slurs are stored ROT13, as in core/hate-terms.js, so this file is not
 * itself a list of them. Each `hit` line is an evasion that has to be caught; each `miss` line an ordinary
 * sentence that must never be deleted, because a filter that eats normal chat gets switched off.
 */
const rot = (s) => s.replace(/[a-z]/g, c => String.fromCharCode((c.charCodeAt(0) - 84) % 26 + 97));
const NWORD = rot('avttre');
const STEM = rot('avtt*');
const filter = compileFilter(
    [STEM, rot('snttbg*'), rot('snt'), rot('fcvp'), rot('pbba'), rot('jrgonpx*'), rot('gbjryurnq*'), rot('puvax')],
    [rot('avtty*'), rot('avttneq*'), rot('puvax va')],
);
const hit = (text, entry = STEM) => assert.equal(findEntry(text, filter), entry, text);
const miss = (text) => assert.equal(findEntry(text, filter), null, text);

test('plain and capitalised', () => {
    hit(NWORD);
    hit(NWORD.toUpperCase());
    hit(`you ${NWORD}.`);
    hit(`${NWORD}!`);
});

test('leetspeak', () => {
    hit(NWORD.replace('i', '1'));
    hit(NWORD.replace('i', '1').replace('e', '3'));
    hit(NWORD.replace('i', '!'));
    hit(NWORD.replace('i', '|'));
    hit(NWORD.replace('i', 'l'));
});

test('lookalike letters, zalgo and invisible characters', () => {
    hit(NWORD.replace('i', 'і'));                             // Cyrillic i
    hit(NWORD.replace('e', 'е'));                             // Cyrillic e
    hit([...NWORD].join('​'));                           // zero-width spaces
    hit([...NWORD].map(c => `${c}́`).join(''));          // combining marks
    hit([...NWORD].map(c => String.fromCodePoint(c.charCodeAt(0) + 0xFEE0)).join(''));   // full width
});

test('spaced out and punctuated', () => {
    hit([...NWORD].join(' '));
    hit([...NWORD].join('.'));
    hit([...NWORD].join('-'));
    hit([...NWORD.replace('i', '1').replace('e', '3')].join(' '));
});

test('Discord markdown', () => {
    hit(`${NWORD[0]}**${NWORD.slice(1, 3)}**${NWORD.slice(3)}`);
    hit(`${NWORD.slice(0, 2)}||${NWORD.slice(2)}||`);
    hit(`${NWORD[0]}_${NWORD.slice(1)}_`);
    hit(`${NWORD.slice(0, 3)}~~${NWORD.slice(3)}~~`);
});

test('stretched letters', () => {
    hit(NWORD.replace('i', 'iiii'));
    hit(NWORD.replace('gg', 'ggggg'));
    hit(NWORD.replace('n', 'nnn'));
});

test('endings on a prefix entry', () => {
    hit(`${NWORD}s`);
    hit(rot('avttnf'));
});

test('whole-word entries stay whole words', () => {
    hit(rot('fcvp'), rot('fcvp'));
    hit(rot('pbba'), rot('pbba'));
    hit(rot('snt'), rot('snt'));
    miss('this curry is really spicy');
    miss('a raccoon got in the bin');
    miss('the cocoon opened');
    miss('flag the post');
    miss('snigger at the back');
});

test('words that only look close', () => {
    miss('Nigeria won the match');
    miss('Niger is a country');
    miss('a small niggle in my knee');
    miss('that niggling feeling');
    miss('a chink in the armor');
});

test('two ordinary words are not joined', () => {
    miss('my wet back hurts');
    miss('wrapped a towel head to toe');
    miss('the FA got fined');
    miss('that\'s pic of me');
});

test('ordinary chat', () => {
    for (const line of ['gg wp everyone', 'good game, nice one!', 'i.e. a b c', 'score was 1 1 3 7', 'grinding the big boss', 'wow!!! ok!', '']) miss(line);
});

test('stretching is one letter at a time, not a free pass for a shorter word', () => {
    miss(NWORD.replace('gg', 'g'));
});

test('an exception reads its wildcards like Discord: a whole word unless it ends in *', () => {
    const n = rot('avttyr');   // the innocent word
    const slur = rot('avttyrg');
    const exact = compileFilter([STEM], [n]);
    assert.equal(findEntry(`a small ${n}`, exact), null);
    assert.equal(findEntry(`a small ${n}s`, exact), STEM, 'plural is not the named word');
    assert.equal(findEntry(`you ${slur}`, exact), STEM, 'a longer slur is not hidden by the exception');
    assert.equal(findEntry(`you n1${slur.slice(2)}`, exact), STEM);
    const prefix = compileFilter([STEM], [`${n.slice(0, -1)}*`]);
    assert.equal(findEntry(`stop ${n}ing`, prefix), null, 'an explicit wildcard spares what it says');
    const phrase = compileFilter([rot('puvax')], ['chink in the armor']);
    assert.equal(findEntry('a chink in the armor', phrase), null);
    assert.equal(findEntry('you chink in here', phrase), rot('puvax'));
});

test('an exception only covers what it names', () => {
    hit(`small niggle but you are a ${NWORD}`);
    hit(`a chink in the armor you ${rot('puvax')}`, rot('puvax'));
});

test('an empty list matches nothing', () => {
    assert.equal(findEntry(NWORD, compileFilter([], [])), null);
    assert.equal(findEntry(NWORD, null), null);
});

test('parseEntries takes lines or commas and drops what Discord would refuse', () => {
    assert.deepEqual(parseEntries('Foo,  bar*\n\n*baz*, foo'), ['foo', 'bar*', '*baz*']);
    assert.deepEqual(parseEntries('two  words'), ['two words']);
    assert.deepEqual(parseEntries('*, **, ' + 'x'.repeat(61)), []);
    assert.equal(parseEntries(Array.from({ length: 5 }, (_, i) => `w${i}`), 3).length, 3);
});

test('matchForms closes up single letters only', () => {
    assert.ok(matchForms('c a t sat').leet.includes('cat sat'));
    assert.ok(matchForms('to be or').leet.includes('to be or'));
});

test('the native rule only blocks, and carries a regex only for words in the list', () => {
    const spec = nativeRuleSpec({ words: [STEM, 'other'], exceptions: ['x'], flagChannelId: '123', enabled: true });
    assert.deepEqual(spec.actions.map(a => a.type), [1]);
    assert.deepEqual(spec.exemptChannels, ['123']);
    assert.equal(spec.triggerMetadata.regexPatterns.length, 1);
    assert.equal(nativeRuleSpec({ words: ['other'], exceptions: [], flagChannelId: null, enabled: true }).triggerMetadata.regexPatterns.length, 0);
});

test('the server warning is one line, defused, and held to Discord\'s 150 characters', () => {
    assert.equal(cleanWarnMessage('  please   dont\n use those words  '), 'please dont use those words');
    assert.equal(cleanWarnMessage(null), '');
    assert.ok(!/@everyone/.test(cleanWarnMessage('hey @everyone')));
    assert.equal([...cleanWarnMessage('x'.repeat(400))].length, MAX_WARN_MESSAGE);
});

test('the native rule shows the server warning, or the standard message when there is none', () => {
    const msg = "please dont mention or use those words/person in the server, this is a safe space for all and we dont want to offend anyone";
    const withMsg = nativeRuleSpec({ words: ['other'], exceptions: [], flagChannelId: null, enabled: true, warnMessage: msg });
    assert.equal(withMsg.actions[0].metadata.customMessage, msg);
    assert.equal(nativeRuleSpec({ words: ['other'], exceptions: [], flagChannelId: null, enabled: true }).actions[0].metadata.customMessage, NATIVE_BLOCK_MESSAGE);
});

test('native regexes stay ASCII (Discord refuses Unicode \\W / \\b as too big to compile) and still read split words', () => {
    const spec = nativeRuleSpec({ words: [STEM, rot('snttbg*')], exceptions: [], flagChannelId: null, enabled: true });
    assert.equal(spec.triggerMetadata.regexPatterns.length, 2);
    for (const p of spec.triggerMetadata.regexPatterns) {
        assert.ok(!/\\[wWbBdDsS]/.test(p), `ASCII classes only: ${p}`);
        const re = new RegExp(p.replace(/^\(\?i\)/, ''), 'i');
        assert.ok(!re.test('a perfectly normal sentence'), p);
    }
    const [n, f] = spec.triggerMetadata.regexPatterns.map(p => new RegExp(p.replace(/^\(\?i\)/, ''), 'i'));
    assert.ok(n.test(rot('ur fnvq a v t t n')) && n.test(rot('a.v.t.t.r.e')));
    assert.ok(f.test(rot('lbh s-n-t-t-b-g')) && !f.test(rot('bs n tbbq gvzr')));
});
