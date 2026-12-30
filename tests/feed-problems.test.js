import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ejs from 'ejs';
import { listFeedProblems, toProblem, FEED_PROBLEM_SOURCES } from '../core/feed-problems.js';

/*
 * "Feeds that stopped working" on the server overview (core/feed-problems.js): what a row becomes, a missing table
 * never breaks the page, and the banner renders nothing when all is well and escapes what the feeds wrote.
 */
const G = '100000000000000552';

test('a row becomes a line with a link to the page that fixes it', () => {
    const yt = FEED_PROBLEM_SOURCES.find((s) => s.kind === 'YouTube channel');
    const p = toProblem(yt, { id: 3, label: 'Maple Hollow', error: 'feed returned\n HTTP 404', fails: 4, suspended_until: null }, G);
    assert.deepEqual(p, { kind: 'YouTube channel', label: 'Maple Hollow', error: 'feed returned HTTP 404', fails: 4, suspended: false, href: `/manage/${G}?page=feeds`, fix: null });
    const ev = FEED_PROBLEM_SOURCES.find((s) => s.kind === 'Repeating event');
    assert.equal(toProblem(ev, { id: 9, label: null, error: '' }, G).href, `/manage/${G}?page=event-reminders`);
    assert.match(toProblem(ev, { id: 9, label: null, error: '' }, G).fix, /press Resume/);
});

test('every source is asked for this server only; a source that errors is skipped', async () => {
    const asked = [];
    const db = { query: async (sql, args) => { asked.push(args); if (/rss_feeds/.test(sql)) throw Object.assign(new Error('no'), { code: 'ER_NO_SUCH_TABLE' }); if (/game_patch_watchers/.test(sql)) return [[{ id: 28, label: 'IGN', error: 'feed returned HTTP 403', fails: 3 }]]; return [[]]; } };
    const list = await listFeedProblems(G, { db });
    assert.equal(asked.length, FEED_PROBLEM_SOURCES.length);
    assert.ok(asked.every((a) => a[0] === G));
    assert.deepEqual(list.map((p) => [p.kind, p.label, p.fails]), [['Game news', 'IGN', 3]]);
});

test('the banner: nothing when all is well, escaped lines when not', () => {
    const file = new URL('../dashboard/views/partials/manage/_feed-problems-banner.ejs', import.meta.url);
    const tpl = ejs.compile(fs.readFileSync(file, 'utf8'));
    assert.equal(tpl({ feedProblems: [] }).trim(), '');
    const html = tpl({ feedProblems: [{ kind: 'RSS feed', label: '<b>x</b>', error: 'HTTP 410', fails: 5, suspended: false, href: `/manage/${G}?page=feeds`, fix: null }] });
    assert.match(html, /A feed stopped working \(1\)/);
    assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
    assert.match(html, /5 checks in a row/);
    assert.match(html, new RegExp(`href="/manage/${G}\\?page=feeds"`));
});

test('wiring: loaded for the overview and shown under the permission banner', () => {
    const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(read('dashboard/services/manage-sections.js'), /const feedProblems = await listFeedProblems\(guildId\)/);
    assert.match(read('dashboard/views/manage-tailwind.ejs'), /_perm-drift-banner[\s\S]{0,200}_feed-problems-banner/);
});
