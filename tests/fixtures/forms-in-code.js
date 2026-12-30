/*
 * Finds every pop-up form in the code, and builds it without running the command around it.
 *
 * A form is a call of modalForm(customId, title, fields) (core/modal-form.js). Its three arguments are run as they stand. A constant of
 * ours has its real value there, in whichever file it is; what only Discord or the database knows is a stand-in, which behaves as a
 * text, a number and a list, and in an id as an id. Where the code decides (? :, &&, ||, ??, LIST[key]) by something that is not known,
 * every way is taken, one after the other. Only the source of this repository is run, and nothing in it reaches the outside: whatever it
 * does not declare is made up.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'acorn';
import * as discord from 'discord.js';

export const ROOT = path.resolve(import.meta.dirname, '../..');
const FOLDERS = ['commands', 'core', 'events', 'handlers', 'interactions', 'jobs', 'services', 'utils'];
/** Names that keep their real meaning. */
const REAL = { Array, Boolean, Date, Infinity, Intl, JSON, Map, Math, NaN, Number, Object, RegExp, Set, String, Symbol, isNaN, parseFloat, parseInt, undefined };

const modules = new Map();
const exists = (file) => modules.has(file) || fs.existsSync(path.join(ROOT, file));
/** A file as { file, code, ast }, read once. With `code`: one that is made up for a test. */
export function moduleAt(file, code = null) {
    if (code !== null || !modules.has(file)) {
        const text = (code ?? fs.readFileSync(path.join(ROOT, file), 'utf8')).replace(/^#!.*/, '');
        modules.set(file, { file, code: text, ast: parse(text, { ecmaVersion: 'latest', sourceType: 'module', allowAwaitOutsideFunction: true, locations: true }) });
    }
    return modules.get(file);
}
export const codeOf = (file) => modules.get(file)?.code ?? fs.readFileSync(path.join(ROOT, file), 'utf8');

/** Every file the bots run, as paths from the root. */
export function botFiles(folders = FOLDERS) {
    return folders.flatMap((folder) => fs.readdirSync(path.join(ROOT, folder), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile() && /\.m?js$/.test(e.name) && !/[\\/]node_modules([\\/]|$)/.test(e.parentPath))
        .map((e) => path.relative(ROOT, path.join(e.parentPath, e.name)).replace(/\\/g, '/'))).sort();
}

const childrenOf = (node) => Object.entries(node).flatMap(([key, v]) => (key === 'loc' ? [] : Array.isArray(v) ? v : [v])).filter((v) => v && typeof v.type === 'string');
/** Calls visit(node, ancestors) for a node and everything in it; ancestors from the outside in. */
export function walk(node, visit, above = []) {
    visit(node, above);
    for (const child of childrenOf(node)) walk(child, visit, [...above, node]);
}

/** [{ mod, file, line, args, above }]: every call of modalForm. */
export function formsIn(files) {
    const found = [];
    for (const file of files) {
        if (file === 'core/modal-form.js' || !codeOf(file).includes('modalForm(')) continue;
        const mod = moduleAt(file);
        walk(mod.ast, (node, above) => {
            if (node.type !== 'CallExpression' || node.callee.name !== 'modalForm') return;
            found.push({ mod, file, line: node.loc.start.line, args: node.arguments, above });
        });
    }
    return found;
}

const MADE_UP = new WeakSet();
/** What nobody knows here. `way.long`: it is far too long, and there are far too many of it. `way.id`: it is wanted for an id. `way.unsure` is set by every use of it. */
function standIn(way, text = way.long ? LONG : '7', id = '12345678901234567890') {
    const items = () => Array.from({ length: way.long ? 40 : 2 }, (_, n) => standIn(way, way.long ? `${n + 1} ${text}` : `${n + 1}`, `${n + 1}`));
    const it = new Proxy(function madeUp() {}, {
        apply: () => { way.unsure = true; return standIn(way, text, id); },
        get(_, key) {
            way.unsure = true;
            if (key === Symbol.toPrimitive) return (hint) => (way.id ? id : hint === 'number' || (hint === 'default' && !way.long) ? 1000 : text);
            if (key === Symbol.iterator) return () => items()[Symbol.iterator]();
            if (key === 'length') return items().length;
            if (key === 'then') return undefined;
            if (typeof key === 'string' && typeof ''[key] === 'function') return (...args) => standIn(way, String(text[key](...args)), id);
            if (typeof key === 'string' && typeof [][key] === 'function') return (...args) => items()[key](...args);
            return standIn(way, text, id);
        },
    });
    MADE_UP.add(it);
    return it;
}

/** The source of a node, with each decision in it handed to $yes and $at, each id to $id, and without await. */
function source(mod, node) {
    const text = (n) => JSON.stringify(mod.code.slice(n.start, n.end).replace(/\s+/g, ' '));
    const names = (n) => {
        const out = new Set();
        walk(n, (x, above) => {
            const p = above.at(-1);
            if (x.type === 'Identifier' && !(p?.type === 'MemberExpression' && p.property === x && !p.computed) && !(p?.type === 'Property' && p.key === x && !p.shorthand)) out.add(x.name);
        });
        return [...out].join(', ');
    };
    const yes = (n, test = source(mod, n)) => `$yes(${text(n)}, () => (${test}), () => [${names(n)}])`;
    const inside = (n) => {
        let out = '', at = n.start;
        const next = [];
        const collect = (x) => { for (const c of childrenOf(x)) { if (SPECIAL[c.type]?.(c, x)) next.push(c); else collect(c); } };
        collect(n);
        for (const c of next.sort((a, b) => a.start - b.start)) { out += mod.code.slice(at, c.start) + source(mod, c); at = c.end; }
        return out + mod.code.slice(at, n.end);
    };
    const SPECIAL = {
        ConditionalExpression: () => true, LogicalExpression: () => true, AwaitExpression: () => true, ThisExpression: () => true, ImportExpression: () => true,
        MemberExpression: (n) => n.computed && n.property.type !== 'Literal',
        Property: (n, parent) => parent?.type === 'ObjectExpression' && n.key.name === 'id' && !n.computed && !n.shorthand && !n.method,
    };
    if (node.type !== 'Property' && !SPECIAL[node.type]?.(node)) return inside(node);
    switch (node.type) {
        case 'ConditionalExpression': return `(${yes(node.test)} ? ${source(mod, node.consequent)} : ${source(mod, node.alternate)})`;
        case 'LogicalExpression': return node.operator === '&&' ? `(${yes(node.left)} && ${source(mod, node.right)})`
            : `(${yes(node.left, node.operator === '??' ? `(${source(mod, node.left)}) != null` : undefined)} ? ${source(mod, node.left)} : ${source(mod, node.right)})`;
        case 'AwaitExpression': return `(${source(mod, node.argument)})`;
        case 'Property': return `id: $id(() => (${source(mod, node.value)}))`;
        case 'MemberExpression': return `$at(${source(mod, node.object)}, ${source(mod, node.property)}, ${text(node)})`;
        default: return '$unknown';   // this, import()
    }
}

/** Runs one node of a file. `way`: { long, id, unsure, choose(key, howMany) }. */
function run(mod, node, above, way) {
    const known = new Map();
    const scope = new Proxy({}, {
        has: (_, name) => !(name in REAL),
        set: (_, name, value) => { known.set(name, { value, unsure: true }); return true; },
        get(_, name) {
            if (name === Symbol.unscopables) return undefined;
            if (name === '$yes') return (text, test, used) => {
                const was = way.unsure;
                let value = null, unsure = true;
                way.unsure = false;
                try { value = test(); unsure = way.unsure || [value, ...used()].some((v) => MADE_UP.has(v)) || way.unsure; } catch { /* it takes the rest of the bot to know */ }
                way.unsure = was || unsure;
                return unsure ? way.choose(text, 2) === 0 : Boolean(value);
            };
            if (name === '$id') return (get) => { const was = way.id; way.id = true; try { return String(get()); } finally { way.id = was; } };
            if (name === '$at') return (list, key, text) => {
                const keys = typeof list === 'object' && list ? Object.keys(list) : [];
                if (!keys.length || (!MADE_UP.has(key) && keys.includes(String(key)))) return list[key];
                way.unsure = true;
                return list[keys[way.choose(text, keys.length)]];
            };
            if (!known.has(name)) {
                const was = way.unsure;
                way.unsure = false;
                const value = lookUp(mod, name, above, way);
                known.set(name, { value, unsure: way.unsure || MADE_UP.has(value) });
                way.unsure = was;
            }
            way.unsure ||= known.get(name).unsure;
            return known.get(name).value;
        },
    });
    return new Function('scope', `with (scope) { return (${source(mod, node)}\n); }`)(scope);
}

/** What a name stands for at a place in a file: a constant or a function of that file or of one it imports, else a stand-in. */
function lookUp(mod, name, above, way) {
    const unknown = standIn(way);
    for (let n = above.length - 1; n >= 0; n--) {
        const place = above[n], outside = above.slice(0, n + 1);
        for (const p of place.params ?? []) { let hit = false; walk(p, (x) => { hit ||= x.type === 'Identifier' && x.name === name; }); if (hit) return unknown; }
        for (const line of Array.isArray(place.body) ? place.body : []) {
            const says = line.declaration ?? line;
            if (says.type === 'FunctionDeclaration' && says.id?.name === name) return says.async ? unknown : careful(() => run(mod, { ...says, type: 'FunctionExpression' }, outside, way), unknown);
            if (says.type === 'VariableDeclaration') {
                const d = says.declarations.find((x) => x.id.type === 'Identifier' && x.id.name === name);
                if (d) return says.kind === 'const' && d.init && !d.init.async ? careful(() => run(mod, d.init, outside, way), unknown) : unknown;
            }
            if (says.type !== 'ImportDeclaration') continue;
            const s = says.specifiers.find((x) => x.local.name === name);
            if (!s) continue;
            if (says.source.value === 'discord.js') return discord[s.imported?.name] ?? unknown;
            const file = path.posix.join(path.posix.dirname(mod.file), says.source.value);
            if (!says.source.value.startsWith('.') || !s.imported || !exists(file)) return unknown;
            const other = moduleAt(file);
            return lookUp(other, s.imported.name, [other.ast], way);
        }
    }
    return unknown;
}

/** A value, or the stand-in where there is none without the rest of the bot. The same for what a function returns. */
function careful(get, unknown) {
    try {
        const value = get() ?? unknown;
        return typeof value === 'function' && !MADE_UP.has(value) ? (...args) => { try { return value(...args) ?? unknown; } catch { return unknown; } } : value;
    } catch { return unknown; }
}

export const LONG = 'A text that is far too long for a form '.repeat(150);

/** [[customId, title, fields], ...]: a form as each way through its decisions makes it. */
export function buildEveryWay(form, { long = false, most = 1000 } = {}) {
    const built = [];
    let plan = [];
    for (;;) {
        const taken = new Map();
        const choose = (key, of) => {
            if (!taken.has(key)) taken.set(key, { pick: plan[taken.size] ?? 0, of });
            return taken.get(key).pick;
        };
        const [customId, title, fields] = form.args, way = { long, id: false, unsure: false, choose };
        way.id = true;
        const id = String(run(form.mod, customId, form.above, way));
        way.id = false;
        built.push([id, run(form.mod, title, form.above, way), run(form.mod, fields, form.above, way)]);
        const steps = [...taken.values()];
        while (steps.length && steps.at(-1).pick >= steps.at(-1).of - 1) steps.pop();
        if (!steps.length) return built;
        if (built.length >= most) throw new Error(`more than ${most} ways through this form`);
        plan = steps.map((s) => s.pick);
        plan[plan.length - 1]++;
    }
}
