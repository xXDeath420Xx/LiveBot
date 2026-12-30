/*
 * Finds places where Discord is asked for one member or user after the other: guild.members.fetch(id) or client.users.fetch(id) in a
 * loop or a .map(), or in a function that is called from one. It reads the code by its brackets; no parser is needed for that.
 */
import { codeOf } from './js-strings.js';

/** One id. fetch() and fetch({ user: [ids] }) are one request for many. */
const ONE = /\b(?:members|users)\s*(?:\?\.|\.)\s*fetch\s*\(\s*(?![{)])/g;
/** What runs a function once for each of something. */
const EACH = /\.\s*(?:map|forEach|flatMap|filter|some|every|reduce|find|findIndex)\s*$/;

/** Where the bracket around `at` opens, or -1. */
function around(code, at) {
    let depth = 0;
    for (let i = at - 1; i >= 0; i--) {
        if (')]}'.includes(code[i])) depth++;
        else if ('([{'.includes(code[i]) && depth-- === 0) return i;
    }
    return -1;
}
/** The last character before `at` that is not a space. */
function before(code, at) {
    let i = at - 1;
    while (i >= 0 && /\s/.test(code[i])) i--;
    return i;
}

/** @returns {{ loop: true } | { inside: string|null }} in a loop, or the name of the function that `at` is in */
export function placeOf(code, at) {
    for (let pos = at; ;) {
        const o = around(code, pos);
        const statement = code.slice(o + 1, pos).split(/[;}]/).at(-1);
        // for (const id of ids) await …;   const who = (id) => …;
        if (code[o] !== '(' && /^\s*(?:for\s*(?:await\s*)?|while\s*)\(/.test(statement)) return { loop: true };
        const short = statement.match(/([\w$]+)\s*[=:]\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*=>[^{]*$/);
        if (short) return { inside: short[1] };
        if (o < 0) return { inside: null };
        const p = before(code, o);
        if (code[o] === '(' && EACH.test(code.slice(Math.max(0, o - 40), o))) return { loop: true };
        if (code[o] === '{' && code.slice(p - 1, p + 1) === '=>') {
            const end = before(code, p - 1);
            const start = code[end] === ')' ? around(code, end) : end - code.slice(0, end + 1).match(/[\w$]*$/)[0].length + 1;
            const head = code.slice(Math.max(0, start - 120), start).replace(/\basync\s*$/, '').trimEnd();
            if (EACH.test(head.replace(/\($/, ''))) return { loop: true };
            const name = head.match(/([\w$]+)\s*[=:]$/)?.[1];
            if (name) return { inside: name };
            if (!/(?:^|[^\w$\])\s])\s*\($/.test(head)) return { inside: null };   // given to something: router.get('/', (req, res) => {
        } else if (code[o] === '{' && code[p] === ')') {
            const start = around(code, p);
            const word = code.slice(Math.max(0, start - 60), start).match(/([\w$]+)\s*$/)?.[1] ?? null;
            if (/^(?:for|await|while)$/.test(word)) return { loop: true };
            if (!/^(?:if|switch|catch|with)$/.test(word)) return { inside: word };
        }
        pos = o;
    }
}

/** @returns {number[]} the lines */
export function askedOneByOne(source) {
    const code = codeOf(source);
    const lines = new Set();
    const helpers = new Set();
    const look = (at, onOutside) => { const where = placeOf(code, at); if (where.loop) lines.add(code.slice(0, at).split('\n').length); else onOutside?.(where.inside); };
    for (const m of code.matchAll(ONE)) look(m.index, (name) => { if (name) helpers.add(name); });
    for (const name of helpers) {
        const called = new RegExp(`(?<![\\w$.])${name.replaceAll('$', '\\$')}(?=\\s*\\()`, 'g');
        for (const m of code.matchAll(called)) if (!/\b(?:function|async)\s*$/.test(code.slice(Math.max(0, m.index - 12), m.index))) look(m.index);
        for (const m of code.matchAll(new RegExp(`\\.\\s*(?:map|forEach|flatMap)\\s*\\(\\s*${name.replaceAll('$', '\\$')}\\s*[,)]`, 'g'))) lines.add(code.slice(0, m.index).split('\n').length);
    }
    return [...lines].sort((a, b) => a - b);
}
