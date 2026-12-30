/*
 * The texts in a JavaScript file: what its string and template literals say, without comments and code. A small
 * scanner, not a parser: enough to look for words people read (tests/commands-named-in-text.test.js). And the other way
 * round, the code without its texts (codeOf), to look at how it is built (tests/one-by-one-lookups.test.js).
 */

/** After these a "/" starts a regular expression, not a division. */
const REGEX_AFTER = /(?:^|[=(,:;!&|?{}[\]+\-*%<>~^]|\b(?:return|typeof|case|in|of|do|else|void|delete|await|yield|new|throw))\s*$/;

/** @returns {{ line: number, text: string }[]} a `${…}` in a template reads as the character \u0000 */
export const stringsOf = (source) => scan(source).strings;

/** The source with texts, comments and regular expressions blanked out. Everything else stays where it is. */
export function codeOf(source) {
    const out = [...source.split('')];
    for (const [from, to] of scan(source).holes) for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' ';
    return out.join('');
}

function scan(source) {
    const out = [];
    const holes = [];   // [from, to): not code
    let i = 0;
    let line = 1;
    const step = () => { if (source[i] === '\n') line++; i++; };
    const ESCAPES = { n: '\n', t: '\t', r: '', '\n': '' };

    function quoted(end) {
        const at = line;
        let text = '';
        step();
        let from = i;
        while (i < source.length && source[i] !== end) {
            if (source[i] === '\\') {
                step();
                const c = source[i];
                text += c in ESCAPES ? ESCAPES[c] : c;
                step();
            } else if (end === '`' && source[i] === '$' && source[i + 1] === '{') {
                holes.push([from, i]);
                step(); step();
                code('}');
                step();
                from = i;
                text += '\u0000';
            } else { text += source[i]; step(); }
        }
        holes.push([from, i]);
        step();
        out.push({ line: at, text });
    }

    function regex() {
        let inClass = false;
        step();
        const from = i;
        while (i < source.length && (inClass || source[i] !== '/') && source[i] !== '\n') {
            if (source[i] === '\\') step();
            else if (source[i] === '[') inClass = true;
            else if (source[i] === ']') inClass = false;
            step();
        }
        holes.push([from, i]);
        step();
    }

    function code(until) {
        let depth = 0;
        let start = i;
        while (i < source.length) {
            const c = source[i];
            if (until && c === until && depth === 0) return;
            if (c === '{') depth++;
            else if (c === '}') depth--;
            if (c === '/' && source[i + 1] === '/') { const from = i; while (i < source.length && source[i] !== '\n') step(); holes.push([from, i]); start = i; continue; }
            if (c === '/' && source[i + 1] === '*') { const from = i; while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) step(); step(); step(); holes.push([from, i]); start = i; continue; }
            if (c === '"' || c === "'" || c === '`') { quoted(c); start = i - 1; continue; }
            if (c === '/' && REGEX_AFTER.test(source.slice(Math.max(start, i - 40), i))) { regex(); start = i - 1; continue; }
            step();
        }
    }
    code(null);
    return { strings: out, holes };
}
