#!/usr/bin/env node
/**
 * Moves pop-up forms that are built the old way over to modalForm() (core/modal-form.js): ModalBuilder with TextInputBuilder in an
 * ActionRowBuilder, and the bare object given to showModal(). Discord calls that layout deprecated since August 2025.
 *
 *   node scripts/forms-to-labels.mjs [--dry-run] [file ...]     without files: all of the bot's code
 *
 * It can be run again at any time, for example after branches were joined that still had old forms: a form that is new already is left
 * alone, and a tree without old ones stays as it is. It prints every form it moved and, with the line, every one it could not. A file
 * with one of those stays as it was: move that one by hand, and run it again for the rest. tests/every-form.test.js fails while there
 * is one left. Once no branch has old forms any more, this file, its table and its test have done their work and can go.
 *
 * Two things go beyond the plain move, and are therefore written down in forms-to-labels.better.mjs:
 *   BETTER    fields that gain from the new layout: a help line in place of a placeholder nobody sees, a list where people had to
 *             type one of a few words. Where a field is no text box any more, the code that reads it is changed too (fieldText)
 *   AFTER     single replacements for the few places no rule covers
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import { AFTER, BETTER, Code } from './forms-to-labels.better.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['commands', 'core', 'events', 'handlers', 'interactions'];
const HELPER = 'core/modal-form.js';
const NAMES = ['ModalBuilder', 'TextInputBuilder', 'TextInputStyle', 'ActionRowBuilder', 'LabelBuilder'];
const WIDTH = 150;
const ALONE = 'a field on its own';   // a function that makes one; no form, so it does not count as one

// ── the syntax tree ──

const kids = (node) => Object.entries(node).filter(([k]) => k !== 'parent' && k !== 'loc').flatMap(([, v]) => v).filter((v) => v && typeof v.type === 'string');
function walk(node, visit) { if (visit(node) === false) return; for (const k of kids(node)) walk(k, visit); }

function parse(code, file) {
    const comments = [];
    const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: file.endsWith('.cjs') ? 'script' : 'module', allowHashBang: true, locations: true, onComment: comments });
    walk(ast, (n) => { for (const k of kids(n)) k.parent = n; });
    return { ast, comments };
}

/** new X().a(1).b(2) → { name: 'X', calls: [{ name: 'a', args }, ...] }; x.a(1) → { name: null, on: 'x', calls }. Else null. */
function chain(node) {
    const calls = [];
    let at = node;
    while (at?.type === 'CallExpression' && at.callee.type === 'MemberExpression' && !at.callee.computed) {
        calls.unshift({ name: at.callee.property.name, args: at.arguments });
        at = at.callee.object;
    }
    if (at?.type === 'NewExpression' && at.callee.type === 'Identifier') return { name: at.callee.name, calls };
    if (at?.type === 'Identifier' && calls.length) return { name: null, on: at.name, calls };
    return null;
}
const isA = (node, name) => { const c = chain(node); return c?.name === name ? c : null; };
const call = (c, name) => c.calls.find((x) => x.name === name)?.args[0] ?? null;

const statementOf = (node) => { let n = node; while (n && !/Statement$|Declaration$/.test(n.type)) n = n.parent; return n; };
const listOf = (statement) => { const p = statement.parent; return p.type === 'SwitchCase' ? p.consequent : Array.isArray(p.body) ? p.body : null; };
const functionOf = (node) => { let n = node.parent; while (n && !/Function/.test(n.type) && n.type !== 'Program') n = n.parent; return n; };

/** Where a name used at `node` is declared: { id, init, statement }, when that is one declaration of its own in a block around it. */
function declared(node, name) {
    for (let n = node.parent; n; n = n.parent) {
        const body = n.type === 'SwitchCase' ? n.consequent : Array.isArray(n.body) ? n.body : null;
        for (const s of body ?? []) {
            if (s.type === 'VariableDeclaration' && s.declarations.length === 1 && s.declarations[0].id.name === name) return { id: name, init: s.declarations[0].init, statement: s, kind: s.kind };
        }
    }
    return null;
}

class CannotMove extends Error {}

/** Put edits { start, end, text } in, each with the line ending its place has: some files mix them. */
function apply(code, edits) {
    let out = code;
    for (const { start, end, text } of [...edits].sort((a, b) => b.start - a.start || b.end - a.end)) {
        const next = code.indexOf('\n', start), crlf = next > 0 && code[next - 1] === '\r';
        out = out.slice(0, start) + (crlf ? text.replace(/\r?\n/g, '\r\n') : text) + out.slice(end);
    }
    return out;
}
/** How a file indents: by two spaces or by four. */
const unitOf = (code) => (/^ {2}\S/m.test(code) && (code.match(/^ {2}\S/gm) ?? []).length > (code.match(/^ {4}\S/gm) ?? []).length / 4 ? '  ' : '    ');

/** One file, all of it or nothing. → { code, done: [text], undone: [text], changed: [ids that are no text boxes any more] } */
export function convert(code, file, { better = BETTER } = {}) {
    const { ast, comments } = parse(code, file), unit = unitOf(code);
    const src = (node) => code.slice(node.start, node.end).replace(/\r\n/g, '\n');
    const at = (node) => `${file}:${node.loc.start.line}`;
    const indentAt = (pos) => /^[ \t]*/.exec(code.slice(code.lastIndexOf('\n', pos - 1) + 1))[0];
    const done = [], undone = [], changed = [];
    let edits = [];

    // ── a field: what the old calls say, as [name, source text] ──

    const style = (node) => {
        if (node.type === 'MemberExpression' && node.object.name === 'TextInputStyle') return node.property.name === 'Paragraph' ? "'paragraph'" : null;
        if (node.type === 'Literal') return node.value === 2 ? "'paragraph'" : null;
        if (node.type === 'ConditionalExpression') {
            const [a, b] = [style(node.consequent), style(node.alternate)];
            return `${src(node.test)} ? ${a ?? "'text'"} : ${b ?? "'text'"}`;
        }
        return src(node);
    };
    const required = (node) => (node.type === 'Literal' && node.value === true ? null : src(node));
    const SETTERS = {
        setCustomId: ['id'], setLabel: ['label'], setStyle: ['type', style], setPlaceholder: ['placeholder'], setValue: ['value'],
        setRequired: ['required', required], setMinLength: ['min'], setMaxLength: ['max'], setDescription: ['help'],
    };
    const RAW = { custom_id: ['id'], label: ['label'], style: ['type', style], placeholder: ['placeholder'], value: ['value'], required: ['required', required], min_length: ['min'], max_length: ['max'] };

    function put(props, name, node, where) {
        const setter = SETTERS[name];
        if (!setter || !node) throw new CannotMove(`${name}() of a text box`);
        const [key, read = src] = setter, text = read(node);
        if (where) {   // set later, under a condition
            const before = props.get(key) ?? 'null', same = src(where.test) === text;
            props.set(key, same && before === 'null' ? text : `${src(where.test)} ? ${text} : ${where.otherwise?.get(key) ?? before}`);
        } else if (text !== null) props.set(key, text);
        else props.delete(key);
    }

    /** x.setValue(a) and if (b) x.setValue(a), between the declaration of x and its use. */
    function laterCalls(found, props, gone) {
        const list = listOf(found.statement);
        const setsOnly = (s) => {
            const body = s.type === 'BlockStatement' ? s.body : [s];
            const all = body.map((x) => (x.type === 'ExpressionStatement' ? chain(x.expression) : null));
            return all.length && all.every((c) => c?.on === found.id && c.calls.every((k) => SETTERS[k.name])) ? all.flatMap((c) => c.calls) : null;
        };
        const branch = (s) => {   // an if, with an else that sets the same things
            const calls = setsOnly(s.consequent);
            if (!calls) return null;
            const out = new Map();
            const otherwise = s.alternate ? (s.alternate.type === 'IfStatement' ? branch(s.alternate) : new Map((setsOnly(s.alternate) ?? []).map((k) => [SETTERS[k.name][0], src(k.args[0])]))) : null;
            if (s.alternate && !otherwise) return null;
            for (const k of calls) put(out, k.name, k.args[0], { test: s.test, otherwise });
            return out;
        };
        for (const s of list.slice(list.indexOf(found.statement) + 1)) {
            const calls = s.type === 'ExpressionStatement' ? setsOnly(s) : null;
            if (calls) { for (const k of calls) put(props, k.name, k.args[0]); gone.push(s); continue; }
            const under = s.type === 'IfStatement' ? branch(s) : null;
            if (under) {
                for (const [key, text] of under) props.set(key, props.has(key) ? text.replace(/ : null$/, ` : ${props.get(key)}`) : text);
                gone.push(s);
            }
        }
    }

    const follow = (node, gone, build) => {   // the thing itself, or a name for it
        if (node.type !== 'Identifier') return build(node, null);
        const found = declared(node, node.name);
        if (!found?.init) return null;
        const out = build(found.init, found);
        if (out) gone.push(found.statement);
        return out;
    };

    const textBox = (node, gone) => follow(node, gone, (init, found) => {
        const c = isA(init, 'TextInputBuilder');
        if (!c) return null;
        const props = new Map();
        for (const k of c.calls) put(props, k.name, k.args[0]);
        if (found) laterCalls(found, props, gone);
        return props;
    });

    /** A row or a label with one text box in it, or null when it is something else. */
    const row = (node, gone) => follow(node, gone, (init) => {
        const action = isA(init, 'ActionRowBuilder');
        if (action) {
            const add = action.calls.filter((k) => k.name === 'addComponents' || k.name === 'setComponents');
            return add.length === 1 && add[0].args.length === 1 ? textBox(add[0].args[0], gone) : null;
        }
        const label = isA(init, 'LabelBuilder');
        if (!label || !call(label, 'setTextInputComponent')) return null;
        const props = textBox(call(label, 'setTextInputComponent'), gone);
        for (const k of label.calls) if (k.name !== 'setTextInputComponent') put(props, k.name, k.args[0]);
        return props;
    });

    // ── writing ──

    const ORDER = ['id', 'label', 'help', 'type', 'options', 'required', 'value', 'placeholder', 'min', 'max', 'channelTypes'];
    const js = (v) => (v instanceof Code ? v.text : typeof v === 'string' ? `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n')}'`
        : Array.isArray(v) ? `[${v.map(js).join(', ')}]` : v && typeof v === 'object' ? `{ ${Object.entries(v).map(([k, x]) => `${k}: ${js(x)}`).join(', ')} }` : String(v));

    /** { id: 'x', label: ... } on one line, or on as many as it takes. */
    function write(props, indent, form = null) {
        const id = /^['"`]([^'"`$]*)['"`]$/.exec(props.get('id') ?? '')?.[1];
        const wish = form && id !== undefined ? form[id] : null;
        if (wish) {
            for (const [k, v] of Object.entries(wish)) if (v === null) props.delete(k); else props.set(k, js(v));
            if (wish.type && wish.type !== 'paragraph' && wish.type !== 'text') changed.push(id);
        }
        const many = Array.isArray(wish?.options) && js(wish.options).length > 100;   // one option a line
        if (many) props.set('options', `[\n${wish.options.map((o) => `${indent}${unit}${unit}${js(o)},\n`).join('')}${indent}${unit}]`);
        const parts = ORDER.filter((k) => props.has(k)).map((k) => (props.get(k) === k ? k : `${k}: ${props.get(k)}`));
        const lines = [];
        for (const p of parts) {
            const last = lines.at(-1);
            if (last !== undefined && indent.length + last.split('\n').at(-1).length + p.split('\n')[0].length + 6 <= WIDTH) lines[lines.length - 1] = `${last}, ${p}`; else lines.push(p);
        }
        return `{ ${lines.join(`,\n${indent}${unit}`)} }`;
    }
    const inList = (entries, indent, lead) => {   // lead: how long the line is before the list
        const one = `[${entries.map((e) => e(indent)).join(', ')}]`;
        if (entries.length === 1 && !one.includes('\n') && lead + one.length < WIDTH) return one;
        const deeper = `${indent}${unit}`;
        return `[\n${entries.map((e) => `${deeper}${e(deeper)},\n`).join('')}${indent}]`;
    };

    /** The form's name in BETTER: how its custom id begins, or the expression for it. */
    const nameOf = (node) => {
        if (!node) return '';
        if (node.type === 'Literal') return String(node.value);
        if (node.type === 'TemplateLiteral') return node.quasis[0].value.cooked;
        if (node.type === 'ConditionalExpression') return nameOf(node.consequent) || nameOf(node.alternate);
        return src(node);
    };
    const wishes = (name) => better[name] ?? better[file] ?? null;
    /** modalForm(id, title, fields), as it stands behind `before` in its line. */
    const formText = (id, name, entries, indent, before) => {
        const head = `modalForm(${src(id)}, ${name}, `;
        return `${head}${inList(entries, indent, indent.length + before.length + head.length + 3)})`;
    };

    /** What stands in addComponents(...), each as a function of the indentation. */
    function entriesOf(args, gone, form) {
        return args.flatMap((arg) => {
            if (arg.type === 'SpreadElement') {
                const rows = arg.argument.type === 'Identifier' ? pushed(arg.argument, gone, form) : null;
                return rows ?? [() => { throw new CannotMove(`...${src(arg.argument)}`); }];
            }
            const props = row(arg, gone);
            if (props) return [(indent) => write(new Map(props), indent, form)];
            if (isA(arg, 'ActionRowBuilder') || isA(arg, 'LabelBuilder')) throw new CannotMove('a field that is no text box');
            if (arg.type === 'CallExpression') return [() => src(arg)];   // a function of the file that makes a field; it is moved below
            throw new CannotMove(src(arg).slice(0, 60));
        });
    }
    /** const rows = [row]; if (a) rows.push(row); */
    function pushed(node, gone, form) {
        const found = declared(node, node.name);
        if (found?.init?.type !== 'ArrayExpression') return null;
        const out = entriesOf(found.init.elements, gone, form), list = listOf(found.statement);
        for (const s of list.slice(list.indexOf(found.statement) + 1)) {
            const inner = s.type === 'IfStatement' && !s.alternate ? (s.consequent.type === 'BlockStatement' && s.consequent.body.length === 1 ? s.consequent.body[0] : s.consequent) : s;
            const c = inner.type === 'ExpressionStatement' ? chain(inner.expression) : null;
            if (c?.on !== found.id) continue;
            if (c.calls.length !== 1 || c.calls[0].name !== 'push') return null;
            const more = entriesOf(c.calls[0].args, gone, form);
            out.push(...(s.type === 'IfStatement' ? more.map((e) => (indent) => `${src(s.test)} && ${e(indent)}`) : more));
            gone.push(s);
        }
        gone.push(found.statement);
        return out;
    }

    /** Take statements out, with the comments right above them. Nothing in `scope` may still use what they declare, except `kept`. */
    function drop(statements, kept, scope, { comment = true } = {}) {
        const inside = (n, s) => n.start >= s.start && n.end <= s.end;
        const names = statements.filter((s) => s.type === 'VariableDeclaration').map((s) => s.declarations[0].id.name);
        walk(scope, (n) => {
            if (n.type !== 'Identifier' || !names.includes(n.name) || (n.parent.type === 'MemberExpression' && n.parent.property === n && !n.parent.computed)) return;
            if (n.parent.type === 'Property' && n.parent.key === n && n.parent.value !== n) return;
            if (statements.some((s) => inside(n, s)) || kept.some((s) => inside(n, s))) return;
            // Another block of the function may have something of its own with the same name.
            if (statements.includes(declared(n, n.name)?.statement)) throw new CannotMove(`${n.name} is used in line ${n.loc.start.line} as well`);
        });
        return statements.map((s) => {
            let start = code.lastIndexOf('\n', s.start - 1) + 1;
            while (comment) {
                const c = comments.find((x) => code.slice(x.end, start).trim() === '' && code.slice(x.end, start).split('\n').length === 2 && code.slice(code.lastIndexOf('\n', x.start - 1) + 1, x.start).trim() === '');
                if (!c) break;
                start = code.lastIndexOf('\n', c.start - 1) + 1;
            }
            let end = code.indexOf('\n', s.end) + 1;
            if (/^[ \t\r]*\n/.test(code.slice(end, end + 200))) end = code.indexOf('\n', end) + 1;
            return { start, end, text: '' };
        });
    }

    // ── the forms ──

    const title = (c) => (call(c, 'setTitle') ? src(call(c, 'setTitle')) : "''");
    const add = (c) => c.calls.filter((k) => /^(add|set)(Label)?Components$/.test(k.name));
    const taken = [];   // ranges of moved forms: what is in them is not looked at again
    const isTaken = (n) => taken.some((t) => n.start >= t.start && n.end <= t.end);
    function attempt(node, what) {
        try { const made = what(); edits.push(...made.edits); taken.push(...made.edits); done.push(`${at(node)}  ${made.name}`); }
        catch (err) { if (!(err instanceof CannotMove)) throw err; undone.push(`${at(node)}  ${err.message}`); taken.push(node); }
    }

    walk(ast, (node) => {
        if (isTaken(node)) return false;
        const c = node.type === 'CallExpression' || node.type === 'NewExpression' ? isA(node, 'ModalBuilder') : null;
        if (c && !(node.parent.type === 'MemberExpression' && node.parent.object === node)) {
            const id = call(c, 'setCustomId'), name = nameOf(id), form = wishes(name);
            attempt(node, () => {
                if (!id) throw new CannotMove('no custom id beside it');
                const gone = [];
                if (add(c).length) {   // all in one expression
                    const entries = entriesOf(add(c).flatMap((k) => k.args), gone, form), indent = indentAt(node.start);
                    const text = formText(id, title(c), entries, indent, code.slice(code.lastIndexOf('\n', node.start - 1) + 1, node.start).trim());
                    return { name, edits: [{ start: node.start, end: node.end, text }, ...drop([...new Set(gone)], [node], functionOf(node))] };
                }
                // const modal = new ModalBuilder()...; modal.addComponents(...);
                const statement = statementOf(node), variable = node.parent.type === 'VariableDeclarator' ? node.parent.id.name : null;
                if (!variable) throw new CannotMove('a form without fields');
                const list = listOf(statement);
                const adders = list.filter((s) => {
                    const inner = s.type === 'ExpressionStatement' ? chain(s.expression) : null;
                    return (inner?.on === variable && add(inner).length) || eachOf(s, variable);
                });
                if (adders.length !== 1) throw new CannotMove(`${adders.length} places that add fields`);
                const each = eachOf(adders[0], variable), indent = indentAt(adders[0].start);
                const entries = entriesOf(each ? each.args : add(chain(adders[0].expression)).flatMap((k) => k.args), gone, form);
                const before = `${statement.kind} ${variable} = `;
                const text = each ? `${before}modalForm(${src(id)}, ${title(c)},\n${indent}${unit}${src(each.over)}.map((${each.params.map(src).join(', ')}) => (${entries[0](indent + unit)})));`
                    : `${before}${formText(id, title(c), entries, indent, before)};`;
                // The form is made where its fields were added, so nothing may use it before that. A comment above it stays.
                const above = { type: 'x', body: list.filter((s) => s.start < adders[0].start) };
                return { name, edits: [{ start: adders[0].start, end: adders[0].end, text },
                    ...drop([statement], [], above, { comment: false }), ...drop([...new Set(gone)], [adders[0]], functionOf(node))] };
            });
            return false;
        }
        if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.property.name === 'showModal' && node.arguments[0]?.type === 'ObjectExpression') {
            const raw = node.arguments[0], prop = (o, key) => o.properties.find((p) => (p.key?.name ?? p.key?.value) === key)?.value ?? null;
            attempt(node, () => {
                const parts = prop(raw, 'components'), id = prop(raw, 'custom_id'), name = nameOf(id);
                if (!id || parts?.type !== 'ArrayExpression') throw new CannotMove('an object without custom_id or a list of components');
                const form = wishes(name);
                const rawRow = (o) => {
                    const box = o?.type === 'ObjectExpression' && prop(o, 'type')?.value === 1 && prop(o, 'components')?.elements?.length === 1 ? prop(o, 'components').elements[0] : null;
                    if (!box || prop(box, 'type')?.value !== 4) throw new CannotMove('a row that is not one text box');
                    const props = new Map();
                    for (const p of box.properties) {
                        const key = p.key.name ?? p.key.value;
                        if (key === 'type') continue;
                        if (!RAW[key]) throw new CannotMove(`${key} of a text box`);
                        const [to, read = src] = RAW[key], text = read(p.value);
                        if (text !== null) props.set(to, text);
                    }
                    return (indent) => write(new Map(props), indent, form);
                };
                const entries = parts.elements.flatMap((e) => {
                    if (e.type !== 'SpreadElement') return [rawRow(e)];
                    const c2 = e.argument;   // ...(a ? [row] : [])
                    if (c2.type !== 'ConditionalExpression' || c2.consequent.elements?.length !== 1 || c2.alternate.elements?.length !== 0) throw new CannotMove(src(e).slice(0, 60));
                    const inner = rawRow(c2.consequent.elements[0]);
                    return [(indent) => `${src(c2.test)} && ${inner(indent)}`];
                });
                const before = code.slice(code.lastIndexOf('\n', raw.start - 1) + 1, raw.start).trim();
                return { name, edits: [{ start: raw.start, end: raw.end, text: formText(id, src(prop(raw, 'title')), entries, indentAt(node.start), before) }] };
            });
            return false;
        }
        return true;
    });

    /** list.forEach((x) => { modal.addComponents(row); }) → { over, params, args } */
    function eachOf(s, variable) {
        const e = s.type === 'ExpressionStatement' ? s.expression : null;
        if (e?.type !== 'CallExpression' || e.callee.property?.name !== 'forEach' || !/Function/.test(e.arguments[0]?.type ?? '')) return null;
        const f = e.arguments[0], body = f.body.type === 'BlockStatement' ? f.body.body : [];
        const c = body.length === 1 && body[0].type === 'ExpressionStatement' ? chain(body[0].expression) : null;
        return c?.on === variable && add(c).length === 1 ? { over: e.callee.object, params: f.params, args: add(c)[0].args } : null;
    }

    // Functions of a file that make one field: return new ActionRowBuilder().addComponents(field);
    walk(ast, (node) => {
        if (isTaken(node)) return false;
        if (node.type !== 'CallExpression' || !isA(node, 'ActionRowBuilder') || node.parent.type === 'MemberExpression') return true;
        const gone = [];
        let props = null;
        try { props = row(node, gone); } catch (err) { if (!(err instanceof CannotMove)) throw err; }
        if (!props) return true;
        attempt(node, () => {
            const text = write(new Map(props), indentAt(node.start)), short = node.parent.type === 'ArrowFunctionExpression' && node.parent.body === node;   // (id) => ({ ... })
            return { name: ALONE, edits: [{ start: node.start, end: node.end, text: short ? `(${text})` : text }, ...drop([...new Set(gone)], [node], functionOf(node))] };
        });
        return false;
    });

    if (undone.length || !edits.length) return { code, done: [], undone, changed: [] };
    edits = edits.filter((e, n) => edits.findIndex((x) => x.start === e.start && x.end === e.end) === n);
    try { return { code: tidyImports(apply(code, edits), file, ['modalForm']), done, undone, changed: [...new Set(changed)] }; }
    catch (err) { return { code, done: [], undone: [`${file}  what came out is no JavaScript: ${err.message}`], changed: [] }; }
}

/** Names of discord.js that are not used any more go; the helper's come in. */
export function tidyImports(code, file, wanted) {
    const { ast } = parse(code, file);
    const cuts = [], imports = ast.body.filter((n) => n.type === 'ImportDeclaration');
    const uses = (name, except) => { let n = 0; walk(ast, (x) => { if (x === except) return false; if (x.type === 'Identifier' && x.name === name) n++; return true; }); return n; };
    const thin = (list, whole) => {   // list: specifiers or properties
        const left = list.filter((s) => !(NAMES.includes((s.imported ?? s.key).name) && !uses((s.local ?? s.value).name, whole)));
        if (left.length === list.length) return;
        if (!left.length) { cuts.push([whole.start, code.indexOf('\n', whole.end) + 1, '']); return; }
        const last = list.indexOf(left.at(-1));
        for (const [n, s] of list.entries()) if (n < last && !left.includes(s)) cuts.push([s.start, list[n + 1].start, '']);
        if (last < list.length - 1) cuts.push([list[last].end, list.at(-1).end, '']);
    };
    for (const i of imports) if (i.source.value === 'discord.js') thin(i.specifiers, i);
    walk(ast, (n) => {
        const from = n.type === 'VariableDeclaration' && n.declarations.length === 1 && n.declarations[0].id.type === 'ObjectPattern' ? n.declarations[0].init : null;
        const source = from?.type === 'AwaitExpression' ? from.argument.source : null;
        if (source?.value === 'discord.js') thin(n.declarations[0].id.properties, n);
    });

    let to = path.posix.relative(path.posix.dirname(file), HELPER);
    if (!to.startsWith('.')) to = `./${to}`;
    const have = imports.find((i) => i.source.value === to);
    if (have) {
        const missing = wanted.filter((w) => !have.specifiers.some((s) => s.imported?.name === w));
        if (missing.length) cuts.push([have.specifiers.at(-1).end, have.specifiers.at(-1).end, `, ${missing.join(', ')}`]);
    } else {
        const last = imports.at(-1);
        cuts.push([last.end, last.end, `\nimport { ${wanted.join(', ')} } from '${to}';`]);
    }
    return apply(code, cuts.map(([start, end, text]) => ({ start, end, text })));
}

/** interaction.fields.getTextInputValue('id') → fieldText(interaction, 'id'), for fields that are no text boxes any more. */
export function readAsText(code, file, ids) {
    let n = 0;
    const out = code.replace(/([\w$.]+)\.fields\.getTextInputValue\((['"])(\w+)\2\)/g, (all, who, quote, id) => { if (!ids.has(id)) return all; n++; return `fieldText(${who}, '${id}')`; });
    return n ? { code: tidyImports(out, file, ['fieldText']), n } : { code, n };
}

/** The single replacements of one file: all of them, or none when one is not there exactly once. Those that were made before count as made. */
export function replaceAll(code, changes) {
    const find = (text) => [...code.matchAll(new RegExp(text.split('\n').map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\r?\\n'), 'g'))];
    const edits = [];
    for (const [from, to] of changes) {
        if (find(to).length && (to.includes(from) || !find(from).length)) continue;
        const at = find(from);
        if (at.length !== 1) return { code, n: 0, missing: from };
        edits.push({ start: at[0].index, end: at[0].index + at[0][0].length, text: to });
    }
    return { code: apply(code, edits), n: edits.length, missing: null };
}

function files(dir) {
    return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
        const f = `${dir}/${e.name}`;
        if (e.isDirectory()) return e.name === 'node_modules' ? [] : files(f);
        return /\.(js|cjs|mjs)$/.test(e.name) && f !== HELPER ? [f] : [];
    });
}

export function run({ dry = false, only = [], say = console.log } = {}) {
    const list = only.length ? only : DIRS.flatMap(files);
    const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8'), save = (f, text) => { if (!dry) fs.writeFileSync(path.join(ROOT, f), text); };
    const now = new Map(), ids = new Set(), undone = [];
    const careful = (f, what) => { try { return what(); } catch (err) { if (!(err instanceof SyntaxError)) throw err; undone.push(`${f}  is no JavaScript: ${err.message}`); return null; } };   // a merge that is not finished
    let moved = 0;
    for (const f of list) {
        const code = read(f);
        if (!/\b(ModalBuilder|TextInputBuilder)\b|showModal\(\s*\{/.test(code)) continue;
        const r = careful(f, () => convert(code, f));
        if (!r) continue;
        for (const line of r.done) say(`moved     ${line}`);
        undone.push(...r.undone);
        moved += r.done.filter((line) => !line.endsWith(ALONE)).length;
        for (const id of r.changed) ids.add(id);
        if (r.code !== code) now.set(f, r.code);
    }
    if (ids.size) {
        for (const f of list) {
            const r = careful(f, () => readAsText(now.get(f) ?? read(f), f, ids));
            if (r?.n) { now.set(f, r.code); say(`reads     ${f}  ${r.n} answers with fieldText`); }
        }
    }
    for (const [f, changes] of Object.entries(AFTER)) {
        if (!list.includes(f) || !fs.existsSync(path.join(ROOT, f))) continue;
        const r = replaceAll(now.get(f) ?? read(f), changes);
        if (r.missing) undone.push(`${f}  not there once: ${r.missing.slice(0, 80).replace(/\s+/g, ' ')}`);
        else if (r.n) { now.set(f, r.code); say(`changed   ${f}  ${r.n} places`); }
    }
    for (const [f, text] of now) save(f, text);
    for (const line of undone) say(`BY HAND   ${line}`);
    say(`${moved} forms moved in ${now.size} files${dry ? ' (nothing written)' : ''}, ${undone.length} left to do by hand`);
    return { moved, files: [...now.keys()], undone };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2);
    const { undone } = run({ dry: args.includes('--dry-run'), only: args.filter((a) => !a.startsWith('--')).map((f) => path.relative(ROOT, path.resolve(f)).split(path.sep).join('/')) });
    process.exit(undone.length ? 1 : 0);
}
