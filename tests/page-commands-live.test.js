/*
 * Every PAGE_COMMANDS prefix (core/page-commands.js) still names a real command path, so a renamed or removed
 * command shows up here instead of as an empty "From Discord" box. Loads the real command modules (needs the
 * same environment as tests/command-split.test.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Collection } from 'discord.js';
import { buildIndex, listCommandPaths } from '../core/universal-commands.js';
import { PAGE_COMMANDS } from '../core/page-commands.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const commands = new Collection();
for (const folder of fs.readdirSync(path.join(ROOT, 'commands'))) {
    const dir = path.join(ROOT, 'commands', folder);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.js'))) {
        const c = (await import(`file://${path.join(dir, f)}`)).default;
        if (c?.data && c.execute) commands.set(c.data.name, c);
    }
}
buildIndex({ commands });
const paths = listCommandPaths().map(p => p.path);

test('every page-command prefix matches at least one command path', () => {
    const dead = [];
    for (const [page, prefixes] of Object.entries(PAGE_COMMANDS)) {
        for (const pre of prefixes.map((p) => p.replace(/^-/, ''))) if (!paths.some(p => p === pre || p.startsWith(`${pre} `))) dead.push(`${page}: ${pre}`);
    }
    assert.deepEqual(dead, []);
});

// 29 December 2026: Utilities (roles for new members, own voice channels, publishing) listed /utilities cleanup and bugs, Roles the reaction
// role panels, Commands the custom commands. A command belongs to one page; the few that fit two are here.
const ON_TWO_PAGES = ['warn', 'timeout', 'kick', 'history', 'native-poll', 'schedule discord'];

test('no page lists the commands of another page', () => {
    const under = (p, pre) => p === pre || p.startsWith(`${pre} `);
    const owners = new Map();
    for (const [page, prefixes] of Object.entries(PAGE_COMMANDS)) {
        const not = prefixes.filter((p) => p.startsWith('-')).map((p) => p.slice(1)), yes = prefixes.filter((p) => !p.startsWith('-'));
        for (const p of paths) if (yes.some((pre) => under(p, pre)) && !not.some((pre) => under(p, pre))) owners.set(p, [...(owners.get(p) ?? []), page]);
    }
    const twice = [...owners].filter(([p, pages]) => pages.length > 1 && !ON_TWO_PAGES.some((pre) => under(p, pre)));
    assert.deepEqual(twice, [], 'leave it out on one of them ("-the prefix"), or name it in ON_TWO_PAGES');
    assert.ok(![...owners].some(([p, pages]) => pages.includes('utilities') && under(p, 'utilities')));
});
