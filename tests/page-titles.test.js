// A page carries the name the menu gave it: 40 of 120 did not ("Raid lockdown" opened "Advanced protection"). And the name is a real heading.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve(import.meta.dirname, '../dashboard/views/partials/manage');

test('every page heading comes from the menu and is a heading', () => {
    const bad = []; let seen = 0;
    for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.ejs') && !x.startsWith('_'))) {   // _name: a piece of a page, or the one for a page we do not have
        const m = /<div class="page-section-title"[^>]*>([\s\S]*?)<\/div>/.exec(fs.readFileSync(path.join(DIR, f), 'utf8'));
        if (!m) continue;
        seen++;
        if (!/<h1><%= locals\.pageTitle \|\| /.test(m[1])) bad.push(f);
    }
    assert.ok(seen > 80, `${seen} pages with a title row`);
    assert.deepEqual(bad, []);
});

test('the manage page passes the name on', () => {
    const shell = fs.readFileSync(path.resolve(DIR, '../../manage-tailwind.ejs'), 'utf8');
    assert.match(shell, /include\(`partials\/manage\/\$\{activePage\.partial\}`, \{ \.\.\.activePage\.data, pageTitle: \(navItemByPage\[page\] \|\| \{\}\)\.title \|\| null \}\)/);
});
