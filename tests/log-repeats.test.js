/* A repeating warning is logged once an hour with a count (utils/log-repeats.js). */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRepeating } from '../utils/log-repeats.js';

test('the first is logged at once, the next hour is counted, and the count is said', () => {
    const out = []; let t = Date.UTC(2026, 11, 29, 10, 0); const warn = createRepeating({ log: { warn: (m, x) => out.push([m, x]) }, now: () => t });
    assert.equal(warn('a', 'slow', { n: 1 }), true); assert.equal(warn('a', 'slow', { n: 2 }), false); warn('a', 'slow'); warn('b', 'other');
    t += 60 * 60 * 1000; warn('a', 'slow', { n: 4 }); t += 60 * 60 * 1000; warn('a', 'slow');
    assert.deepEqual(out, [['slow', { n: 1 }], ['other', undefined], ['slow (2 more since 10:00 UTC)', { n: 4 }], ['slow', undefined]]);
    assert.equal(warn('once', 'x', undefined, { every: Infinity }), true); t += 1e12; assert.equal(warn('once', 'x', undefined, { every: Infinity }), false);
});

test('the noisy places use it', () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'); const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    assert.equal((read('core/bot-manager.js').match(/warnRepeating\(`rest:/g) || []).length, 2);
    assert.match(read('utils/command-localization.js'), /warnRepeating\(`i18n:\$\{json\.name\}`/);
    assert.doesNotMatch(read('core/guild-analyzer.js'), /logger\.warn\(`\[Analyzer\] scan \$\{scanId\}: template cap hit for bot \$\{t\.botId\}`\);\s*continue;/);
});
