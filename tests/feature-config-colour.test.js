// A settings page with a colour nobody has chosen must not store one when something else is saved. The page is rendered and run with a small stand-in
// for the browser: only what the colour row needs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

class El {
    constructor(tag) { this.tag = tag; this.attrs = {}; this.kids = []; this.on = {}; this.value = ''; }
    setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return this.attrs[k] ?? null; } hasAttribute(k) { return k in this.attrs; } removeAttribute(k) { delete this.attrs[k]; }
    addEventListener(t, f) { (this.on[t] ||= []).push(f); } dispatchEvent(e) { for (const f of this.on[e.type] || []) f(e); return true; } focus() {}
    fire(t) { this.dispatchEvent({ type: t }); }
}
const el = (tag, props = {}, ...kids) => { const n = new El(tag); for (const [k, v] of Object.entries(props)) if (/^(data-|aria-)/.test(k)) n.setAttribute(k, v); else n[k] = v; n.kids = kids.filter(Boolean); return n; };
const cut = (src, from, to) => { const a = src.indexOf(from); assert.ok(a > 0, from); return src.slice(a, src.indexOf(to, a)); };

function colourRow(value) {
    const src = read('dashboard/views/partials/manage/feature-config.ejs').replace(/\r\n/g, '\n');
    const make = cut(src, "            case 'color': {", "            case 'channel':").replace("case 'color': {", '{');
    const extra = cut(src, "        } else if (f.type === 'color') {", '\n        }\n').replace("} else if (f.type === 'color') {", '{') + '\n}';
    const readControl = cut(src, '    function readControl(node) {', '\n    }\n') + '\n    }';
    const build = new Function('el', 'fcTheme', 'value', 'Event', `var common = { 'data-type': 'color' }; var f = { type: 'color' }; var extra = null;
        var ctl = (function() ${make.trim()})();
        ${extra}
        ${readControl}
        return { ctl: ctl, extra: extra, read: function() { return readControl(ctl); } };`);
    return build(el, '#22c55e', value, class { constructor(type) { this.type = type; } });
}

test('nobody chose a colour: nothing is sent, and the page says Default', () => {
    const r = colourRow(null);
    assert.equal(r.ctl.value, '#22c55e', "the picker shows the server's theme colour");
    assert.equal(r.read(), '');
    const [text, back] = r.extra.kids;
    assert.deepEqual([text.text, text.hidden, back.hidden], ['Default', false, true]);
});

test('a chosen colour is sent, and can be given up again', () => {
    const r = colourRow(null);
    r.ctl.value = '#ff0000'; r.ctl.fire('input');
    assert.equal(r.read(), '#ff0000');
    const [text, back] = r.extra.kids;
    assert.deepEqual([text.hidden, back.hidden], [true, false]);
    back.fire('click');
    assert.equal(r.read(), '');
    assert.equal(back.hidden, true);
});

test('a stored colour stays what it is', () => { assert.equal(colourRow('#5865f2').read(), '#5865f2'); });
