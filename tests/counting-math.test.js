import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCountExpression as ev, looksLikeExpression, MAX_EXPRESSION_LENGTH } from '../core/counting-math.js';
import { describeMode } from '../core/counting-manager.js';

test('the example from the request counts 1, 2, 3, 4', () => {
    // A plain `1` is counted by the handler itself; the rest go through the evaluator.
    assert.deepEqual([1, ev('1+1'), ev('1*3'), ev('2*2')], [1, 2, 3, 4]);
});

test('operator precedence follows PEMDAS', () => {
    assert.equal(ev('2+3*4'), 14);
    assert.equal(ev('(2+3)*4'), 20);
    assert.equal(ev('2*(3+4)-1'), 13);
    assert.equal(ev('10-4-3'), 3);          // left to right
    assert.equal(ev('2^3^2'), 512);         // right to left
    assert.equal(ev('2**3'), 8);
    assert.equal(ev('2+3^2*2'), 20);
    assert.equal(ev('100/10/5'), 2);
});

test('spaces, unary signs and the multiplication/division/minus symbols', () => {
    assert.equal(ev('1 + 1'), 2);
    assert.equal(ev('--3+5'), 8);
    assert.equal(ev('+4'), 4);
    assert.equal(ev('2×3'), 6);
    assert.equal(ev('6÷3'), 2);
    assert.equal(ev('8−3'), 5);
    assert.equal(ev('4^-1*4'), 1);
});

test('arithmetic is exact: only whole numbers count', () => {
    assert.equal(ev('1/3*3'), 1);           // never rounds through a float
    assert.equal(ev('7/2'), null);
    assert.equal(ev('2^-1'), null);
    assert.equal(ev('10/4*2'), 5);
});

test('results that cannot be a count are not counts', () => {
    assert.equal(ev('1-3'), null);          // negative
    assert.equal(ev('-2^2'), null);         // -4
    assert.equal(ev('12-25'), null);        // a date is chat, never a wrong count
    assert.equal(ev('1/0'), null);
    assert.equal(ev('0^-1'), null);
    assert.equal(ev('99999999999999999999+1'), null);   // beyond a safe integer
    assert.equal(ev('0+0'), 0);
});

test('anything that is not plain arithmetic is ignored', () => {
    for (const t of ['lol 2', '2 lol', '1+', '+', '(1+2', '1+2)', '()', '3(4)', '1e3+1', '1.5+1.5', '2 2', 'a+b', '', '   ',
        'Math.max(1,2)', '2;3', '`1+1`', '1+1\n2', '1,000+1', '5 - 2 hours']) {
        assert.equal(ev(t), null, JSON.stringify(t));
    }
});

test('a plain number is not an expression (the counting handler counts those itself)', () => {
    assert.equal(looksLikeExpression('7'), false);
    assert.equal(ev('7'), null);
    assert.equal(looksLikeExpression('(7)'), true);
    assert.equal(ev('(7)'), 7);
});

test('hostile input is refused quickly instead of computed', () => {
    const started = Date.now();
    for (const t of ['9^9^9^9', '9**9**9**9', '(((((((((((((((((1)))))))))))))))))', '9^99', '99999^99999', '1' + '+1'.repeat(40),
        '2^64', '1000000^20']) {
        assert.equal(ev(t), null, t);
    }
    assert.equal(ev('x'.repeat(MAX_EXPRESSION_LENGTH + 1)), null);
    assert.equal(ev('1+'.repeat(40) + '1'), null);   // over the length cap
    assert.ok(Date.now() - started < 500, 'must not do real work for these');
});

test('there is no eval or Function in the evaluator', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../core/counting-math.js', import.meta.url), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(src, /\beval\s*\(|new\s+Function|\bFunction\s*\(/);
});

test('describeMode mentions math counting only when it is on', () => {
    const base = { fail_mode: 'reset', react_on_valid: 1, announce_milestones: 1 };
    assert.doesNotMatch(describeMode({ ...base, allow_math: 0 }), /Math counts/);
    assert.doesNotMatch(describeMode(base), /Math counts/);
    assert.match(describeMode({ ...base, allow_math: 1 }), /Math counts/);
});

test('math counting is opt-in for every channel: migration default, command option and dashboard switch', async () => {
    const { readFileSync } = await import('node:fs');
    const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
    assert.match(read('migrations/537_counting_math.js'), /allow_math TINYINT\(1\) NOT NULL DEFAULT 0/);
    assert.match(read('commands/games/arcade.js'), /setName\('math-expressions'\)/);
    assert.match(read('commands/games/arcade-counting-handler.js'), /\['math-expressions', 'allow_math'\]/);
    assert.match(read('dashboard/routes/api/features/counting.js'), /allow_math: 'math-expressions'/);
    assert.match(read('dashboard/views/partials/manage/counting.ejs'), /\['allow_math',/);
    // The chat handler only evaluates when the channel has it on.
    assert.match(read('core/counting-manager.js'), /!numberMatch && channel\.allow_math \? evaluateCountExpression\(content\) : null/);
});
