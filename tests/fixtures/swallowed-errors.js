/**
 * Finds the places in a source text where an error is thrown away. Read by tests/takeover-static-guard.test.js.
 *
 * Three shapes:
 *   - `.catch(() => …)`: an arrow that does not take the error;
 *   - `catch { }` / `catch (e) { }`: a block with nothing in it;
 *   - `.catch((e) => …)` / `catch (e) { … }` where `e` is never read: it takes the error and does nothing with it.
 *
 * A place is let through when `silent:` with the reason stands on its first line, on one of the two lines above,
 * or inside it. This is a reader of text, not a parser: strings, template texts, comments and regular expressions
 * are stepped over so a bracket inside one does not end a block early, and that is all it knows of the language.
 */

/** Index just past the bracket that closes the one at `open`. -1 when the text ends first. */
export function closeOf(src, open) {
    const pairs = { '(': ')', '{': '}', '[': ']' };
    const stack = [];
    let i = open;
    const skipString = (q) => { i++; while (i < src.length && src[i] !== q) { if (src[i] === '\\') i++; i++; } };
    const skipTemplate = () => {
        i++;
        while (i < src.length && src[i] !== '`') {
            if (src[i] === '\\') { i += 2; continue; }
            if (src[i] === '$' && src[i + 1] === '{') { i = closeOf(src, i + 1); if (i < 0) { i = src.length; return; } continue; }
            i++;
        }
    };
    const regexCanStart = () => {
        let j = i - 1;
        while (j >= 0 && /[ \t]/.test(src[j])) j--;
        return j < 0 || /[(,=:[!&|?{};\n>]/.test(src[j]) || /\breturn$/.test(src.slice(Math.max(0, j - 6), j + 1));
    };
    for (; i < src.length; i++) {
        const c = src[i];
        if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
        if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); if (i < 0) return -1; i++; continue; }
        if (c === '/' && regexCanStart()) {
            let inClass = false;
            i++;
            while (i < src.length && src[i] !== '\n' && (inClass || src[i] !== '/')) {
                if (src[i] === '\\') i++;
                else if (src[i] === '[') inClass = true;
                else if (src[i] === ']') inClass = false;
                i++;
            }
            continue;
        }
        if (c === '"' || c === "'") { skipString(c); continue; }
        if (c === '`') { skipTemplate(); continue; }
        if (pairs[c]) { stack.push(pairs[c]); continue; }
        if (c === ')' || c === '}' || c === ']') {
            if (stack.pop() !== c) return -1;
            if (!stack.length) return i + 1;
        }
    }
    return -1;
}

const lineOf = (src, index) => src.slice(0, index).split('\n').length;
const uses = (body, name) => new RegExp(`(^|[^\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(body);
const withoutComments = (body) => body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

/**
 * @param {string} src
 * @returns {Array<{ line: number, kind: 'no-parameter'|'empty-block'|'unused', text: string }>}
 *     every place an error is thrown away with no `silent:` reason, in the order of the text
 */
export function swallowedErrors(src) {
    const lines = src.split('\n');
    const found = [];
    const add = (start, end, kind) => {
        const first = lineOf(src, start);
        const last = lineOf(src, Math.max(start, end - 1));
        const near = lines.slice(Math.max(0, first - 3), last).join('\n');
        if (/silent:/.test(near)) return;
        if (/^\s*(\/\/|\*|\/\*)/.test(lines[first - 1])) return;   // a catch written in a comment
        found.push({ line: first, kind, text: lines[first - 1].trim().slice(0, 110) });
    };

    // .catch(<arrow>)
    for (const m of src.matchAll(/\.catch\(\s*(?:async\s*)?(?:\(\s*([\w$]*)\s*\)|([\w$]+))\s*=>/g)) {
        const name = m[1] || m[2] || '';
        const open = m.index + m[0].indexOf('(');
        const end = closeOf(src, open);
        if (!name) { add(m.index, end < 0 ? m.index + m[0].length : end, 'no-parameter'); continue; }
        if (end < 0) continue;
        const body = src.slice(m.index + m[0].length, end - 1);
        if (!uses(body, name)) add(m.index, end, 'unused');
    }
    // catch (e) { … }  /  catch { }
    for (const m of src.matchAll(/(^|[^.\w$])catch\s*(?:\(\s*([\w$]+)\s*\))?\s*\{/g)) {
        const at = m.index + m[1].length;
        const open = m.index + m[0].length - 1;
        const end = closeOf(src, open);
        if (end < 0) continue;
        const body = src.slice(open + 1, end - 1);
        const name = m[2] || '';
        if (!body.trim()) { add(at, end, 'empty-block'); continue; }
        if (name && !uses(withoutComments(body), name)) add(at, end, 'unused');
    }
    return found.sort((a, b) => a.line - b.line);
}

export default { swallowedErrors, closeOf };
