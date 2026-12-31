import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/*
 * Slash commands whose options were changed: every text they show in Discord's menu has its five translations, and none
 * is left over from an option that is gone. (tests/command-localization.test.js checks all commands, with a database.)
 */
process.env.BOT_ENCRYPTION_KEY ||= '0'.repeat(64);
// Command -> its file, and the part of it to look at (/alerts gets more groups from other files when it is deployed).
const COMMANDS = { destiny: ['commands/games/destiny.js', 'destiny.'], alerts: ['commands/admin/alerts.js', 'alerts.freegames.'], community: ['commands/admin/community.js', 'community.'], grow: ['commands/community/grow.js', 'grow.'], qotd: ['commands/community/qotd.js', 'qotd.'], weather: ['commands/info/weather.js', 'weather.'] };
const files = Object.fromEntries(['de', 'es-ES', 'fr', 'ja', 'pt-BR'].map((l) => [l, JSON.parse(fs.readFileSync(new URL(`../locales/commands/${l}.json`, import.meta.url), 'utf8'))]));

for (const [name, [file, part]] of Object.entries(COMMANDS)) {
    test(`/${name}: translations and options belong together`, async () => {
        const { default: command } = await import(`../${file}`);
        const paths = new Set();
        (function walk(node, key) { paths.add(`${key}.description`); for (const o of node.options || []) walk(o, `${key}.${o.name}`); })(command.data.toJSON(), name);
        for (const [locale, texts] of Object.entries(files)) {
            const keys = Object.keys(texts).filter((k) => k.startsWith(part));
            assert.deepEqual(keys.filter((k) => !paths.has(k)), [], `${locale}: left over`);
            assert.deepEqual([...paths].filter((k) => k.startsWith(part) && !texts[k]), [], `${locale}: not translated`);
        }
    });
}

test('no language promises to identify plants', () => {
    for (const [locale, texts] of Object.entries(files)) assert.doesNotMatch(`${texts['weather.plant.description']} ${texts['weather.plant.identify.description']}`, /bestimm|dentifi|識別/i, locale);
});
