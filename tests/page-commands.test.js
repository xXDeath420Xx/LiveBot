import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { commandsForPage, PAGE_COMMANDS, OWN_SECTION } from '../core/page-commands.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

const catalog = { commands: [
    { name: 'music', paths: [
        { path: 'music play', slash: 'music play', text: null, description: 'Play a song' },
        { path: 'music settings 247', slash: 'music settings 247', text: null, description: '24/7' },
    ] },
    { name: 'voice', paths: [{ path: 'voice stay', slash: null, text: '/voice stay', description: 'Stay in voice' }] },
    { name: 'cannabis', serverOnly: true, paths: [{ path: 'cannabis toke', slash: 'cannabis toke', description: 'x' }] },
    { name: 'engage', paths: [
        { path: 'engage birthday set', slash: 'engage birthday set', description: 'Set your birthday' },
        { path: 'engage birthdays', slash: 'engage birthdays', description: 'not a birthday-group path' },
    ] },
    { name: 'nothing', paths: [{ path: 'nothing', slash: null, text: null, description: 'unreachable' }] },
    { name: 'arcade', paths: [{ path: 'arcade trivia start', slash: null, text: '/arcade trivia start', description: 'Start a trivia game' }] },
    { name: 'cat', paths: [{ path: 'cat inventory', slash: null, text: '/cat inventory', description: 'Your cats' }] },
] };

test('slash and text forms, with what to do for each', () => {
    const r = commandsForPage('music', catalog);
    assert.deepEqual(r.items.map(i => [i.form, i.kind]), [['/music play', 'slash'], ['/music settings 247', 'slash']]);
    assert.equal(r.more, 0);
});

test('a game is shown by its name in the menu, with what to type where that is another one', () => {
    assert.deepEqual(commandsForPage('games', catalog).items.map(i => [i.form, i.kind, i.typed]), [['/trivia start', 'game', '/arcade trivia start']]);
    assert.deepEqual(commandsForPage('minigames', catalog).items.map(i => [i.form, i.kind, i.typed]), [['/cat inventory', 'game', undefined]]);
});

test('prefixes match whole words only', () => {
    const r = commandsForPage('birthday', catalog);
    assert.deepEqual(r.items.map(i => i.form), ['/engage birthday set']);
});

test('the box on the page: its heading is the same element with the same style as "What this does" above it', () => {
    const viewsDir = path.join(import.meta.dirname, '../dashboard/views');
    const html = createViewEngine({ viewsDir }).renderFile(path.join(viewsDir, 'partials/kit/_help.ejs'), { help: { page: 'music', help: 'Plays music.', recommended: null }, commands: commandsForPage('music', catalog, { limit: 1 }) });
    const heads = [...html.matchAll(/<(h\d) class="([^"]*)"[^>]*>([^<]*)</g)].map((m) => m.slice(1));
    assert.deepEqual(heads, [['h2', 'cf-help-label', 'What this does'], ['h2', 'cf-help-label', 'From Discord']]);
    assert.match(html, /<code>\/music play<\/code>/);
    assert.match(html, /1 more on the <a href="\?page=commands">Commands page<\/a>/);
});

test('limit and more', () => {
    const r = commandsForPage('music', catalog, { limit: 1 });
    assert.equal(r.items.length, 1);
    assert.equal(r.more, 1);
});

test('no box for pages without commands, with their own section, or with only per-server commands', () => {
    assert.equal(commandsForPage('catalog', catalog), null);
    assert.equal(commandsForPage('voice-stay', catalog), null);
    assert.ok(OWN_SECTION.has('voice-stay'));
    assert.equal(commandsForPage('music', { commands: [] }), null);
    assert.equal(commandsForPage('music', null), null);
});

test('map entries are well formed', () => {
    for (const [page, prefixes] of Object.entries(PAGE_COMMANDS)) {
        assert.match(page, /^[a-z0-9-]+$/);
        assert.ok(Array.isArray(prefixes) && prefixes.length, page);
        for (const p of prefixes) assert.match(p, /^-?[a-z0-9]+[a-z0-9-]*( [a-z0-9-]+)*$/, `${page}: ${p}`);
    }
});

test('a page leaves out what belongs to another page, also from "and 12 more"', () => {
    const paths = ['link-filter enable', 'link-filter threats status', 'link-filter threats qr'].map((path) => ({ path, slash: path, description: '' }));
    const both = { commands: [{ paths }] };
    assert.deepEqual([commandsForPage('link-filter', both).items.map((i) => i.form), commandsForPage('link-filter', both).more], [['/link-filter enable'], 0]);
    assert.equal(commandsForPage('message-threats', both).items.length, 2);
    // A prefix that holds a whole prefix of another page takes its commands too, unless it leaves them out.
    const mine = (p) => !p.startsWith('-'), all = Object.entries(PAGE_COMMANDS);
    const taken = all.flatMap(([page, own]) => own.filter(mine).flatMap((wide) => all.filter(([other]) => other !== page).flatMap(([other, theirs]) => theirs.filter((p) => mine(p) && p.startsWith(`${wide} `) && !own.includes(`-${p}`)).map((p) => `${page} lists ${p}, which is on ${other}`))));
    assert.deepEqual(taken, []);
    assert.ok(!PAGE_COMMANDS.utilities.includes('utilities'), 'bug reports and the bots of the server are not on that page');
});
