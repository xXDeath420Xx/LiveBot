import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageSet } from '../dashboard/middleware/not-found.js';
import { buildManageNav, PAGE_ALIASES } from '../core/manage-nav.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { parsePageMap } from '../core/settings-index.js';
import { PROTECTION_GRID } from '../core/security-overview-logic.js';
import { MOUNTS, slashPath } from '../core/command-mounts.js';

/*
 * What the bot writes in Discord leads somewhere: every dashboard link it posts names a page that exists, each protection on the
 * security score opens its own page, and the moderation messages name commands as Discord shows them ("/moderation namefilter").
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const files = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(`${dir}/${e.name}`) : e.name.endsWith('.js') ? [`${dir}/${e.name}`] : []));
const pages = pageSet({ nav: buildManageNav(FEATURE_SPECS), pageMap: parsePageMap(read('dashboard/views/manage-tailwind.ejs')), aliases: PAGE_ALIASES });

test('every dashboard page the bot links to exists', () => {
    const bad = [];
    for (const f of ['commands', 'core', 'interactions', 'events', 'jobs', 'handlers', 'utils'].flatMap(files)) {
        for (const m of read(f).matchAll(/[?&]page=([a-z][a-z0-9-]+)/g)) if (!pages.has(m[1])) bad.push(`${f}: ${m[1]}`);
    }
    assert.deepEqual(bad, []);
});

test('each protection on the security score opens its own page', () => {
    for (const g of PROTECTION_GRID) assert.ok(pages.has(g.page), `${g.key}: ${g.page}`);
    const page = (key) => PROTECTION_GRID.find((g) => g.key === key).page;
    assert.equal(page('linkPolicy'), 'link-filter');
    assert.equal(page('commissionFilter'), 'commission-filter');
});

test('the answers of the commission and name filter buttons name the commands as Discord has them', () => {
    assert.equal(slashPath('commission-filter'), 'moderation commission-filter');
    for (const f of ['interactions/buttons/commission_false_positive.js', 'interactions/buttons/name_filter.js']) {
        const code = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
        const old = [...code.matchAll(/`\/([a-z-]+) /g)].map((m) => m[1]).filter((name) => MOUNTS[name]);
        assert.deepEqual(old, [], f);
    }
});
