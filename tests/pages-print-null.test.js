// The browser writes the word "null" when a page hands append() or replaceChildren() an empty element ("this, or nothing"). Seen in the preview of the
// verification wizard on 2026-12-29; six more places could do it. Our own el()/h() helpers skip empty elements, the browser's calls do not: use '' there,
// or .filter(Boolean) on a list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const ts = createRequire(import.meta.url)('typescript'); const K = ts.SyntaxKind;
const CALLS = new Set(['append', 'prepend', 'replaceChildren', 'before', 'after', 'replaceWith']);

const empty = (e) => {
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (e.kind === K.NullKeyword || e.kind === K.FalseKeyword || (ts.isIdentifier(e) && e.text === 'undefined')) return true;
    if (ts.isConditionalExpression(e)) return empty(e.whenTrue) || empty(e.whenFalse);
    if (ts.isBinaryExpression(e)) {
        if (e.operatorToken.kind === K.AmpersandAmpersandToken) return true;
        if (e.operatorToken.kind === K.BarBarToken || e.operatorToken.kind === K.QuestionQuestionToken) return empty(e.right);
    }
    return false;
};
/** The elements of a list written in place, or of a list the same script made under that name. */
function items(e, lists) {
    while (ts.isParenthesizedExpression(e)) e = e.expression;
    if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap((x) => (ts.isSpreadElement(x) ? items(x.expression, lists) : [x]));
    if (ts.isConditionalExpression(e)) return [...items(e.whenTrue, lists), ...items(e.whenFalse, lists)];
    if (ts.isIdentifier(e) && lists.has(e.text)) return lists.get(e.text).flatMap((x) => items(x, new Map()));
    return [];
}
export function printsNull(code) {
    const sf = ts.createSourceFile('x.js', code, 99, true, ts.ScriptKind.JS); const lists = new Map(); const bad = [];
    const each = (node, fn) => { fn(node); ts.forEachChild(node, (c) => each(c, fn)); };
    each(sf, (n) => { if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) lists.set(n.name.text, [...(lists.get(n.name.text) || []), n.initializer]); });
    each(sf, (n) => {
        if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || !CALLS.has(n.expression.name.text)) return;
        const args = n.arguments.flatMap((a) => (ts.isSpreadElement(a) ? items(a.expression, lists) : [a]));
        if (args.some(empty)) bad.push(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
    });
    return bad;
}

test('the check sees both ways and accepts the two cures', () => {
    assert.deepEqual(printsNull("box.append('a', x ? el('b') : null)"), [1]);
    assert.deepEqual(printsNull("const out = [el('a'), x && el('b')];\nbox.replaceChildren(...out);"), [2]);
    assert.deepEqual(printsNull("const out = [el('a'), x ? el('b') : null];\nbox.replaceChildren(...out.filter(Boolean));\nbox.append(x ? el('b') : '');\nel('div', {}, x ? el('b') : null);"), []);
});

function* files(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (!/^(vendor|ebook|node_modules)$/.test(e.name)) yield* files(p); } else if (/\.(ejs|js)$/.test(e.name) && !/\.min\./.test(e.name)) yield p;
    }
}
test('no page can print "null"', () => {
    const bad = [];
    for (const top of ['dashboard/views', 'dashboard/public/js']) for (const f of files(path.join(ROOT, top))) {
        const src = fs.readFileSync(f, 'utf8');
        const scripts = f.endsWith('.ejs') ? [...src.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1].replace(/<%[\s\S]*?%>/g, '0')) : [src];
        for (const code of scripts) if (CALLS.size && /\.(append|prepend|replaceChildren|before|after|replaceWith)\(/.test(code)) for (const line of printsNull(code)) bad.push(`${path.relative(ROOT, f)} (line ${line} of its script)`);
    }
    assert.deepEqual(bad, []);
});
