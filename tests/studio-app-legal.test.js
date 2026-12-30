import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ejs from 'ejs';
import { CATEGORIES, LEGAL_DOCS, STUDIO_FACTS } from '../dashboard/content/legal/data-inventory.js';
import { APP_RELEASES_PAGE } from '../dashboard/routes/downloads.js';
import { SCOPES } from '../dashboard/routes/auth-studio-app.js';

/*
 * The download page offers two Windows programs. Every legal page that speaks of Studio names the second one too, the Studio App
 * with OBS built in: its files and updates come from GitHub, not from our site.
 */
const views = path.join(import.meta.dirname, '../dashboard/views');
const render = (view) => ejs.render(fs.readFileSync(path.join(views, `${view}.ejs`), 'utf8'), { user: null, facts: STUDIO_FACTS }, { filename: path.join(views, `${view}.ejs`) });
const pages = Object.fromEntries(['privacy-tailwind', 'terms-tailwind', 'eula-tailwind', 'studio-privacy', 'studio-faq', 'studio-how-it-works', 'studio-overview'].map((v) => [v, render(v)]));

test('every page about Studio names the Studio App, and all but the overview say its files and updates come from GitHub', () => {
    for (const [name, html] of Object.entries(pages)) {
        assert.ok(html.includes('Studio App'), `${name}: names it`);
        if (name !== 'studio-overview') assert.ok(/Studio App[^]{0,900}GitHub/.test(html), `${name}: GitHub`);
        const today = html.split('id="changelog"')[0];   // the list of changes may say what it used to say
        assert.ok(!/only from certifriedmultitool\.com|certifriedmultitool\.com only/.test(today), `${name}: no longer says our site is the only source`);
    }
    assert.ok(pages['studio-privacy'].includes('<h2 id="studio-app">') && pages['studio-privacy'].includes('href="#studio-app"'), 'its own part on Studio privacy');
    assert.ok(pages['eula-tailwind'].includes('not made or endorsed by the OBS Project'), 'eula: whose program it is');
});

test('the facts on the pages are the ones the site itself uses', () => {
    assert.equal(APP_RELEASES_PAGE, `${STUDIO_FACTS.appRepo}/releases`);
    assert.ok(pages['eula-tailwind'].includes(`href="${APP_RELEASES_PAGE}"`), 'eula links the releases');
    assert.ok(pages['studio-privacy'].includes(`every ${STUDIO_FACTS.appUpdateHours} hours`) && pages['studio-how-it-works'].includes(`every ${STUDIO_FACTS.appUpdateHours} hours`));
    const studio = CATEGORIES.find((c) => c.id === 'studio').rows.filter((r) => r.data.startsWith('Studio App'));
    assert.equal(studio.length, 3, 'what it keeps, its updates and its Twitch sign-in are in the data list');
    assert.ok(studio.some((r) => r.where.includes(STUDIO_FACTS.appDataDir)));
});

test('its Twitch sign-in asks for one permission and our server stores nothing, as the pages say', () => {
    assert.deepEqual(SCOPES, ['channel:read:stream_key']);
    const src = fs.readFileSync(path.join(import.meta.dirname, '../dashboard/routes/auth-studio-app.js'), 'utf8');
    assert.ok(!/utils\/db\.js|\bpool\b|req\.session|res\.cookie|writeFile/.test(src), 'no database, session, cookie or file');
    for (const view of ['studio-privacy', 'privacy-tailwind']) assert.ok(/stores nothing/.test(pages[view]), view);
});

test('the list of policies gives the date each page carries itself', () => {
    const on = { '/terms': 'terms-tailwind', '/privacy': 'privacy-tailwind', '/eula': 'eula-tailwind', '/legal/data': 'legal-data', '/legal/voice': 'legal-voice', '/studio/privacy': 'studio-privacy' };
    for (const d of LEGAL_DOCS.filter((x) => x.updated)) {
        const page = fs.readFileSync(path.join(views, `${on[d.href]}.ejs`), 'utf8');
        assert.equal(new Date(`${page.match(/Last updated (\w+ \d+, \d{4})/)[1]} UTC`).toISOString().slice(0, 10), d.updated, d.href);
    }
});
