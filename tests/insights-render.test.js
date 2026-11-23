/*
 * The insight pages render server-side (DB-free): the Server insights and Moderation accuracy partials, their
 * registration in the manage navigation (section, pageMap, title), and the owner console's Platform metrics page
 * with its nav entry. The pages fetch their numbers as JSON; tests/insights-db.test.js covers those answers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createViewEngine } from '../dashboard/services/view-engine.js';
import { PAGES } from '../core/manage-nav.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const views = path.join(root, 'dashboard/views');
const engine = createViewEngine({ viewsDir: views, cache: false });

function renderPartial(page, locals) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ins-r-'));
    try {
        const file = path.join(dir, 'p.ejs');
        fs.writeFileSync(file, `<%- include(${JSON.stringify(path.join(views, `partials/manage/${page}`))}) %>`);
        return engine.renderFile(file, locals);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const guild = { id: '100000000000493001', name: 'Fixture server' };

test('Server insights partial renders its sections, scoped to the server', async () => {
    const html = await renderPartial('insights', { guild });
    assert.match(html, /id="ins-root" data-guild="100000000000493001"/);
    for (const id of ['ins-heat', 'ins-busy', 'ins-quiet', 'ins-dead', 'ins-flow', 'ins-ret']) assert.match(html, new RegExp(`id="${id}"`));
    assert.match(html, /\/manage\/\$\{GID\}\/insights\/data/);
    assert.match(html, /Busiest hours/);
    assert.match(html, /members who turned message logging off with \/privacy/);
    // Light and Sand get their own series steps; dark is the default.
    assert.match(html, /:root\[data-theme="light"\] \.ins-root, :root\[data-theme="sand"\] \.ins-root/);
    assert.match(html, /@media \(max-width: 640px\)/);
    assert.doesNotMatch(html, /innerHTML/);
});

test('Moderation accuracy partial renders its sections and period picker', async () => {
    const html = await renderPartial('mod-accuracy', { guild });
    assert.match(html, /id="ma-root" data-guild="100000000000493001"/);
    for (const id of ['ma-det', 'ma-act', 'ma-trend', 'ma-days']) assert.match(html, new RegExp(`id="${id}"`));
    assert.match(html, /<option value="90" selected>/);
    assert.match(html, /mod-accuracy\/data\?days=/);
    assert.doesNotMatch(html, /innerHTML/);
});

test('both pages are in the manage navigation and the page map', () => {
    const ins = PAGES.find(p => p.page === 'insights');
    const ma = PAGES.find(p => p.page === 'mod-accuracy');
    assert.equal(ins?.section, 'logging');
    assert.equal(ma?.section, 'moderation');
    const tpl = fs.readFileSync(path.join(views, 'manage-tailwind.ejs'), 'utf8');
    assert.match(tpl, /'insights': \{ partial: 'insights', data: \{ guild \} \}/);
    assert.match(tpl, /'mod-accuracy': \{ partial: 'mod-accuracy', data: \{ guild \} \}/);
    assert.match(tpl, /'insights': 'Server Insights'/);
});

test('owner console: Platform metrics page renders with its nav entry active', async () => {
    const html = await engine.renderFile(path.join(views, 'super-admin-platform-metrics.ejs'), {
        user: { id: '1', username: 'owner', avatar: null, discriminator: '0' }, isSuperAdmin: true,
    });
    assert.match(html, /<h1 class="page-title">Platform metrics<\/h1>/);
    assert.match(html, /href="\/super-admin\/platform-metrics" class="cf-owner-nav-item is-active" aria-current="page"/);
    assert.match(html, /\/api\/super-admin\/platform-metrics/);
    assert.match(html, /id="speed"/);
    assert.match(html, /id="writers"/);
    assert.match(html, /GoLiveSlow/);
});
