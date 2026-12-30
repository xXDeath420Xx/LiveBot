import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { stubs } from './fixtures/kit-rollout-a-stubs.js';

/*
 * Mass actions page: every form on it reaches a handler that reads what the form sends. "Sync from CSV" posted a
 * file to an empty handler and always answered with an error; importing is on the Import and export page.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const server = fs.readFileSync(path.join(root, 'dashboard/server.js'), 'utf8');
const engine = createViewEngine({ viewsDir: path.join(root, 'dashboard/views'), cache: false });
const html = engine.renderFile(path.join(root, 'dashboard/views/partials/manage/mass.ejs'), stubs().mass)
    .replace(/<script\b[\s\S]*?<\/script>/gi, '');

// The four actions are in a file of their own (dashboard/routes/mass-actions.js), one route() each over shared readers of the form.
const actions = fs.readFileSync(path.join(root, 'dashboard/routes/mass-actions.js'), 'utf8');

test('every form on the page has a handler that reads each of its fields', () => {
    const forms = [...html.matchAll(/<form\b[^>]*action="\/manage\/\d+\/([^"]+)"[^>]*>([\s\S]*?)<\/form>/gi)];
    assert.deepEqual(forms.map(f => f[1]), ['mass-assign-role', 'mass-remove-role', 'mass-kick', 'mass-ban']);
    assert.match(server, /registerMassActionRoutes\(app,/);
    for (const [, slug, body] of forms) {
        assert.ok(actions.includes(`route('${slug}',`), `nothing answers ${slug}`);
        for (const [, name] of body.matchAll(/<(?:input|select|textarea)\b[^>]*\sname="([^"]+)"/gi)) {
            assert.match(actions, new RegExp(`body\\??\\.${name}\\b`), `${slug} never reads ${name}`);
        }
    }
});

test('importing a file is a link to the page that does it', () => {
    assert.doesNotMatch(html, /type="file"/);
    assert.match(html, /<a href="\/manage\/222222222222222222\?page=csv"/);
    assert.ok(server.includes("'/manage/:guildId/import-csv'"), 'the Import and export page has its handler');
});
