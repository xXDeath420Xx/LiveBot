import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/*
 * The Following page (/studio/web/following) showed its four count boxes with "0" while it loaded: the block starts hidden, but
 * studio-web.css gives .sw-kpis display: grid, which beat the browser's own [hidden] rule. studio-web.css now makes [hidden] win for
 * the Studio Web kit's sw-* classes (cf-settings.css already does it for cf-*). Checked here on the view, the script and the CSS;
 * the page itself was checked in the owner's Chrome (wave-d-report.md).
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');

test('the count block starts hidden and carries a Studio Web kit class', () => {
    const view = read('dashboard/views/studio-web-following.ejs');
    const m = view.match(/<dl class="([^"]*)" id="swf-kpis"([^>]*)>/);
    assert.ok(m, 'the count block');
    assert.match(m[1], /\bsw-kpis\b/);
    assert.match(m[2], /\shidden\b/, 'hidden until the counts are in');
    assert.match(read('dashboard/public/js/studio-web/following.js'), /\$\('swf-kpis'\)\.hidden = false/, 'the script shows it once loaded');
});

test('[hidden] beats the kit\'s own display for sw-* classes, with !important, and nothing later brings a hidden sw-* back', () => {
    const css = strip(read('dashboard/public/css/studio-web.css'));
    const rule = css.match(/\[hidden\]:is\(\[class\*="sw-"\]\)\s*\{\s*display:\s*none\s*!important;\s*\}/);
    assert.ok(rule, 'the [hidden] rule for sw-* classes');
    assert.match(css, /\.sw-kpis\s*\{[^}]*display:\s*grid/, 'the grid it has to beat is still there');
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
        const sel = m[1].trim();
        if (/\[hidden\]/.test(sel) && /display:\s*(?!none)[a-z-]+\s*!important/.test(m[2])) assert.fail(`${sel} shows hidden elements`);
    }
    const settings = strip(read('dashboard/public/css/cf-settings.css'));
    assert.match(settings, /\[hidden\]:is\(\[class\*="cf-"\]/, 'the kit already does the same for cf-* classes');
});

test('every element a Studio Web page starts hidden with an sw-* class is covered by the rule', () => {
    const dir = path.join(root, 'dashboard/views');
    const files = fs.readdirSync(dir).filter((f) => /^studio-web.*\.ejs$/.test(f));
    let n = 0;
    for (const f of files) {
        for (const m of read(`dashboard/views/${f}`).matchAll(/<[a-z]+\s[^>]*class="([^"]*)"[^>]*\shidden\b[^>]*>/g)) {
            if (/(^|\s)sw-/.test(m[1])) n++;
        }
    }
    assert.ok(n >= 3, `found ${n}`);
});
