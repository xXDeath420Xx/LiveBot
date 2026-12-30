import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { stubs } from './fixtures/kit-rollout-a-stubs.js';

/*
 * The Language page promises what the bot does: it said that level-ups and welcomes follow the chosen language, but
 * neither of the two files that write them ever looks at a translation.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const html = createViewEngine({ viewsDir: views, cache: false }).renderFile(path.join(views, 'partials/manage/language.ejs'), stubs().language);
const replies = /Bot replies<\/div>\s*<p[^>]*>([\s\S]*?)<\/p>/.exec(html)[1].replace(/<[^>]*>/g, '');

test('only messages that are translated are said to follow the language', () => {
    const [follows, english] = replies.split(/Everything else is in English/);
    assert.match(follows, /follow the language chosen above/);
    assert.ok(english, 'the rest is said to be in English');
    for (const [name, file] of [['level-ups', 'core/leveling-manager.js'], ['welcomes', 'core/greeting-manager.js']]) {
        const translated = /utils\/i18n\.js/.test(fs.readFileSync(path.join(root, file), 'utf8'));
        assert.equal(follows.includes(name), translated, `${name}: ${file}`);
    }
});
