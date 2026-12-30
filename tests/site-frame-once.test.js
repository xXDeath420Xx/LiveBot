/*
 * Every page the theme check can draw (scripts/theme-audit/pages.mjs: about 290 real templates with invented data), in the new and in
 * the old layout: it has one header, at most one menu of the place it is in, and no id of the frame twice. Two pages drew the
 * menu of the channels a second time when it became part of the frame.
 */
import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { register } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

process.env.NODE_ENV = 'test';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
register(pathToFileURL(path.join(root, 'scripts/site-shots/stubs/hooks.mjs')).href, { data: { root } });   // no database
const { buildPages } = await import('../scripts/theme-audit/pages.mjs');

const count = (html, re) => (html.match(re) || []).length;
const FRAME_IDS = ['cfs-place', 'cfs-place-servers', 'cfs-menubar-btn', 'cfs-channel-menu', 'cfSidenav', 'cfs-menu-btn', 'cfs-drawer', 'main-content'];

for (const menus of ['new', 'old']) {
    test(`every page in the ${menus} layout: one header, one menu, no id of the frame twice`, async () => {
        const { pages } = await buildPages({ root, menus });
        assert.ok(pages.length > 280, `${pages.length} pages`);
        const wrong = [];
        let servers = 0, channels = 0;
        for (const p of pages) {
            const html = p.html('dark');
            const say = (what) => wrong.push(`${p.id}: ${what}`);
            for (const id of FRAME_IDS) if (count(html, new RegExp(`\\sid="${id}"`, 'g')) > 1) say(`id ${id} twice`);
            if (count(html, /<header class="cfs-header/g) + count(html, /<nav class="navbar"/g) > 1) say('two headers');
            const signedIn = /class="cfs-account"|id="userMenuBtn"/.test(html);
            if (menus === 'new') {
                if (/id="userMenuBtn"|class="sb-tabs"|class="sw-nav-group"|id="cfSwitcherBtn"/.test(html)) say('a part of the old menus');
                if (signedIn && !/id="cfs-place"/.test(html)) say('no switcher');
                const server = /id="cfSidenav"/.test(html), channel = /id="cfs-channel-menu"/.test(html);
                servers += server; channels += channel;
                if ((server || channel) !== /id="cfs-menubar-btn"/.test(html)) say('a menu without its bar, or a bar without a menu');
                if (/^\/(stream|studio\/web)(\/|\?|$)/.test(p.path) !== channel) say(`${p.path}: ${channel ? 'has' : 'has not'} the menu of the channels`);
            } else if (/cfs-menubar|cfs-sheet|id="cfs-place"|section-area/.test(html)) say('a part of the new menus');
        }
        assert.deepEqual(wrong, []);
        if (menus === 'new') assert.ok(servers > 160 && channels >= 14, `${servers} server pages and ${channels} channel pages with their menu`);
    });
}
