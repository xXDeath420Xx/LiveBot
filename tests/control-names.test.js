import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { namelessControls } from './fixtures/control-names.js';
import { createViewEngine } from '../dashboard/services/view-engine.js';

/*
 * Every field and button of every page has a name a screen reader can say, and what reacts to a click can be reached with
 * the keyboard. Read from the templates (tests/fixtures/control-names.js), because most pages need data to render.
 */
const views = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dashboard/views');
const templates = fs.readdirSync(views, { recursive: true }).map(String).filter((f) => f.endsWith('.ejs')).sort();
const count = (html) => { const r = namelessControls(html); return [r.fields.length, r.buttons.length]; };

test('the check itself: what counts as a name', () => {
    assert.deepEqual(count('<input type="text" placeholder="Search">'), [1, 0], 'a placeholder is not a name');
    assert.deepEqual(count('<label>Size</label><input type="range">'), [1, 0], 'a label beside it is not tied to it');
    assert.deepEqual(count('<label for="a">Size</label><input id="a"><label>Tick <input type="checkbox"></label><input aria-label="x"><select title="y"></select>'), [0, 0]);
    assert.deepEqual(count('<label><input type="checkbox"> Slow mode <input type="number"> seconds</label>'), [1, 0], 'a label names one field');
    assert.deepEqual(count('<input type="hidden"><input type="file" hidden><button id="later" hidden></button>'), [0, 0]);
    assert.deepEqual(count('<button><i class="fas fa-times"></i></button><button>&times;</button><button>×</button>'), [0, 3], 'an icon or a cross is not a name');
    assert.deepEqual(count('<button><i class="fas fa-save"></i> Save</button><button><%= label %></button><button title="Close">×</button>'), [0, 0]);
    assert.deepEqual(count('<!-- <button><i></i></button> --><script>const s = "<button><i></i></button>";</script>'), [0, 0]);
});

test('every field and button of every template has a name', () => {
    const missing = [];
    for (const f of templates) {
        const r = namelessControls(fs.readFileSync(path.join(views, f), 'utf8'));
        for (const x of [...r.fields, ...r.buttons]) missing.push(`${f}:${x.line} ${x.tag.slice(0, 100)}`);
    }
    assert.ok(templates.length > 200, `${templates.length} templates`);
    assert.deepEqual(missing, []);
});

test('a framed page says its name in a main heading, shown or not', () => {
    const engine = createViewEngine({ viewsDir: views, cache: false });
    const page = (bodyHtml) => engine.renderFile(path.join(views, 'site-frame.ejs'), { title: 'Sign <in> · CertiFried', description: 'x', bodyHtml });
    const heads = (html) => (html.match(/<h1\b[^>]*>[^<]*<\/h1>/g) || []);
    assert.deepEqual(heads(page('<nav></nav><main id="main-content" tabindex="-1"><h2>One</h2></main>')), ['<h1 class="visually-hidden">Sign &lt;in&gt;</h1>']);
    assert.match(page('<main id="main-content"><h2>One</h2></main>'), /<main id="main-content"><h1 class="visually-hidden">/, 'first thing in the page');
    assert.deepEqual(heads(page('<main><h1 class="x">Holidays</h1></main>')), ['<h1 class="x">Holidays</h1>'], 'one heading, not two');
});

test('what reacts to a click can also be reached with the keyboard', () => {
    const mouseOnly = [];
    for (const f of templates) {
        const src = fs.readFileSync(path.join(views, f), 'utf8').replace(/<%[\s\S]*?%>/g, (s) => s.replace(/[^\n]/g, ' ')).replace(/<!--[\s\S]*?-->/g, (s) => s.replace(/[^\n]/g, ' '));
        for (const m of src.matchAll(/<(?!button|a\b|input|select|textarea|label|summary|option|form|body)([a-z][a-z0-9]*)\b[^>]*\sonclick="([^"]*)"[^>]*>/gi)) {
            // A click beside an open window closes it: its own Close button does the same. A stopped click does nothing.
            if (/event\.target|stopPropagation\(\)|^close\w*\(/.test(m[2]) || /\stabindex="0"/.test(m[0])) continue;
            // A row or a heading that holds a button: the button's click reaches it.
            if (/<button\b/.test(src.slice(m.index, m.index + 700).split(/<\/t[hr]>/)[0])) continue;
            mouseOnly.push(`${f}:${src.slice(0, m.index).split('\n').length} ${m[0].slice(0, 100)}`);
        }
    }
    assert.deepEqual(mouseOnly, []);
});
