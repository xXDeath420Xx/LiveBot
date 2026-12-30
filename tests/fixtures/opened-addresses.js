/*
 * Finds every place in our code that opens an address (or a file) which is not written in the code itself, for
 * tests/opened-addresses.test.js. A scanner, not a parser: it follows a name back to where it was made and to every value it was given
 * since, in the same file and no further. When in doubt it says that the address is open, and somebody has to write down where it is from.
 * discord.js belongs to it: a text given as a picture, sound or attachment is an address for it, or the name of a file, and it opens both.
 */

/** The source with comments blanked out (positions stay), so that a call in a comment is not found. */
export function withoutComments(source) {
    let out = '';
    for (let i = 0; i < source.length;) {
        const c = source[i], two = source.slice(i, i + 2);
        if (two === '//' && source[i - 1] !== ':' && source[i - 1] !== '\\') { while (i < source.length && source[i] !== '\n') { out += ' '; i++; } continue; }
        if (two === '/*') { const end = source.indexOf('*/', i + 2); const stop = end < 0 ? source.length : end + 2; out += source.slice(i, stop).replace(/[^\n]/g, ' '); i = stop; continue; }
        if (c === '"' || c === "'") { let j = i + 1; while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1; out += source.slice(i, j + 1); i = j + 1; continue; }
        out += c; i++;
    }
    return out;
}

/** The text from `at` to the comma or bracket that ends an argument or a value. */
export function valueAt(source, at) {
    let depth = 0, i = at;
    for (; i < source.length; i++) {
        const c = source[i];
        if (c === '"' || c === "'" || c === '`') {
            const quote = c; let inside = 0;
            for (i++; i < source.length; i++) {
                if (source[i] === '\\') { i++; continue; }
                if (quote === '`' && source.startsWith('${', i)) { inside++; i++; continue; }
                if (inside && source[i] === '}') { inside--; continue; }
                if (!inside && source[i] === quote) break;
            }
            continue;
        }
        if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) { if (!depth) break; depth--; } else if (!depth && (c === ',' || c === ';')) break;
        else if (!depth && c === '\n' && source.slice(at, i).trim() && !/[=+?:&|(.,]\s*$/.test(source.slice(at, i)) && !/^\s*[.+?:&|]/.test(source.slice(i + 1))) break;
    }
    return source.slice(at, i).trim();
}

const HOST = /^(['"`])(?:https?|wss?):\/\/[^'"`$/]+(?:[/?#:]|\1)/;
const CONSTANT = /^(?:`\$\{)?(?:\w+\.)?[A-Z][A-Z0-9_]{2,}\b(?!\()/;   // SOME_API, `${SOME_API}/…`, config.SOME_API

/** Is this expression an address on a host that the code itself (or our own configuration) names? */
export function isFixed(source, expression, before, depth = 0) {
    let e = expression.trim().replace(/^await\s+/, '');
    while (e.startsWith('(') && e.endsWith(')')) e = e.slice(1, -1).trim();
    if (HOST.test(e) || CONSTANT.test(e) || /^process\.env\./.test(e) || /^`\$\{process\.env\./.test(e)) return true;
    if (/^new URL\(/.test(e)) { const [a, b] = argumentsOf(e.slice(8, -1)); return isFixed(source, b && /^['"`]\//.test(a) ? b : a, before, depth); }
    if (e.startsWith('[')) return argumentsOf(e.slice(1, -1)).filter(Boolean).every((one) => isFixed(source, one, before, depth));
    const choice = splitChoice(e);
    if (choice) return choice.every((part) => isFixed(source, part, before, depth));
    if (depth > 4) return false;
    const name = e.match(/^(?:`\$\{)?(this\.\w+|[A-Za-z_$][\w$]*)(?:\.(?:toString\(\)|href)|\.replace\([^)]*\))?(?=$|[\s+}])/)?.[1];
    return Boolean(name) && valuesOf(source, name, before).every((at) => at !== null && isFixed(source, valueAt(source, at), at, depth + 1));
}

const REACH = 40_000;   // how far back a name is looked for, in characters
/** Where the values stand that `name` can have at `before`; null for one that comes from outside: a parameter, a part of an object. */
function valuesOf(source, name, before) {
    const ends = (pattern, text, offset = 0) => [...text.matchAll(pattern)].map((m) => offset + m.index + m[0].length);
    if (name.startsWith('this.')) { const at = ends(new RegExp(`${name.replace('.', '\\.')}\\s*=(?!=)\\s*`, 'g'), source); return at.length ? at : [null]; }
    const n = name.replace(/\$/g, '\\$'), offset = Math.max(0, before - REACH), text = source.slice(offset, before);
    const made = [
        ...ends(new RegExp(`(?:\\b(?:const|let|var)\\s+|[,{]\\s*)${n}\\s*=(?!=|>)\\s*`, 'g'), text, offset).map((at) => [at, at]),
        ...ends(new RegExp(`\\b(?:const|let|var)\\s+${n}\\s+of\\s+`, 'g'), text, offset).map((at) => [at, at]),
        // const { name } = …, (name) => …, function (a, { name }) { …, and name => …
        ...ends(new RegExp(`\\b(?:const|let|var)\\s*[{[][^=;]*?(?<![\\w$.])${n}(?![\\w$]|\\s*[:=])[^=;]*?[}\\]]\\s*=`, 'g'), text, offset).map((at) => [at, null]),
        ...ends(new RegExp(`(?<!\\b(?:if|for|while|switch|catch)\\s*)\\((?:[^()]|\\([^()]*\\))*?(?<![\\w$.])${n}(?![\\w$]|\\s*[:=(.])(?:[^()]|\\([^()]*\\))*?\\)\\s*(?:=>|\\{)`, 'g'), text, offset).map((at) => [at, null]),
        ...ends(new RegExp(`(?<![\\w$.])${n}\\s*=>`, 'g'), text, offset).map((at) => [at, null]),
    ].sort((a, b) => a[0] - b[0]);
    if (!made.length) {
        const top = ends(new RegExp(`^(?:export\\s+)?(?:const|let|var)\\s+${n}\\s*=\\s*`, 'gm'), source.slice(0, offset));   // a constant at the top of a long file
        return top.length ? [top.at(-1)] : [null];
    }
    const [from, first] = made.at(-1);
    return [first, ...ends(new RegExp(`(?<![\\w$.])${n}\\s*(?:\\|\\||\\?\\?)?=(?!=|>)\\s*`, 'g'), source.slice(from, before), from)];
}

function argumentsOf(text) {
    const out = [];
    for (let at = 0; at < text.length;) { const v = valueAt(text, at); out.push(v); at = text.indexOf(v, at) + v.length + 1; if (!v) break; }
    return out;
}
/** a ? b : c, a || b and a ?? b, at the top level only → the values it can have. */
function splitChoice(e) {
    let depth = 0, quote = '', q = -1, colon = -1;
    for (let i = 0; i < e.length; i++) {
        const c = e[i];
        if (quote) { if (c === '\\') i++; else if (c === quote) quote = ''; continue; }
        if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
        if ('([{'.includes(c)) depth++; else if (')]}'.includes(c)) depth--;
        if (depth) continue;
        const two = e.slice(i, i + 2);
        if (two === '||' || two === '??') return [e.slice(0, i), e.slice(i + 2)];
        if (c === '?' && e[i + 1] !== '.' && q < 0) q = i;
        else if (c === ':' && q >= 0 && colon < 0) colon = i;
    }
    return q > 0 && colon > q ? [e.slice(q + 1, colon), e.slice(colon + 1)] : null;
}

const CALLS = [
    ['fetch', /(?<![\w$.'"])(?:globalThis\.|global\.)?(?:fetch|fetchImpl|fetchFn|nodeFetch|undiciFetch)\(\s*/g],
    ['axios', /\baxios(?:\.(?:get|post|put|patch|delete|head|request))?\(\s*/g],
    ['http', /\bhttps?\.(?:get|request)\(\s*/g],
    ['socket', /\bnew (?:WebSocket|WS|EventSource)\(\s*/g],
    ['feed', /\.parseURL\(\s*/g],
    ['browser', /\.goto\(\s*/g],
    ['canvas', /\bloadImage\(\s*/g],
    ['attachment', /\bnew (?:Discord\.)?AttachmentBuilder\(\s*/g],
];

// What discord.js is told to make or change, and the fields it opens.
const DISCORD = /\b(?:emojis|stickers|soundboardSounds|scheduledEvents|roles)\.(?:create|edit)\(\s*|\.createWebhook\(\s*|\.editMe\(\s*|\b(?:guild|me|webhook|application|client\.user)\.edit\(\s*/g;
const FIELD = /(?<![\w$.'"])(?:attachment|file|avatar|banner|icon|image|splash|discoverySplash)\s*:\s*|(?<=[{,]\s*)(?=(?:attachment|file|avatar|banner|icon|image|splash|discoverySplash)\s*[,}])/g;   // file: x, and { file }
const SETTERS = /(?<![eE]mbed)\.(?:setAvatar|setBanner|setIcon|setSplash|setDiscoverySplash)\(\s*/g;

// Not an address: bytes we hold already, nothing at all, or a page's own script inside a text.
const HELD = /^(?:await\s+)?(?:Buffer\.|null\b|undefined\b|(?:[\w$.]*\.)?(?:\w*[bB]uf(?:fer)?|png)$)/;
const IN_THE_PAGE = /^(?:location\.|['"`]\/)/;

/** → [{ line, call, address }] of a file's source: what it opens and does not fix itself. */
export function openedIn(raw) {
    const source = withoutComments(raw), out = [];
    const add = (call, index, at) => {
        const address = valueAt(source, at);
        if (!address || address.startsWith('...') || (call === 'fetch' && address.startsWith('{')) || HELD.test(address) || IN_THE_PAGE.test(address) || isFixed(source, address, at)) return;
        out.push({ line: source.slice(0, index).split('\n').length, call, address: address.replace(/\s+/g, ' ').slice(0, 90) });
    };
    for (const [call, pattern] of CALLS) {
        if (call === 'canvas' && /\bfunction loadImage\(/.test(source)) continue;   // a function of its own by that name
        for (const m of source.matchAll(pattern)) {
            if (/(?:function|async)\s*$/.test(source.slice(Math.max(0, m.index - 20), m.index))) continue;   // the function of that name
            add(call, m.index, m.index + m[0].length);
        }
    }
    const fields = (text, offset, index) => { for (const f of text.matchAll(FIELD)) add('discord', index, offset + f.index + f[0].length); };
    for (const m of source.matchAll(DISCORD)) {
        let at = m.index + m[0].length, what = valueAt(source, at);
        const next = at + what.length + (source.slice(at + what.length).match(/^\s*,\s*/)?.[0].length ?? 0), second = valueAt(source, next);
        if (/edit\(\s*$/.test(m[0]) && second && next > at + what.length) [at, what] = [next, second];   // .edit(which one, options)
        if (what.startsWith('{')) { fields(what, at, m.index); continue; }
        // The options were put together before, in a variable: look at what was put in.
        const name = what.match(/^[A-Za-z_$][\w$]*$/)?.[0];
        const made = name ? [...source.matchAll(new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*=\\s*(?=\\{)`, 'g'))] : [];
        if (!made.length) { add('discord', m.index, at); continue; }   // put together somewhere else
        for (const set of made) { const o = set.index + set[0].length; fields(valueAt(source, o), o, m.index); }
        for (const set of source.matchAll(new RegExp(`(?<![\\w$.])${name}\\.(?:attachment|file|avatar|banner|icon|image|splash)\\s*=(?!=)\\s*`, 'g'))) add('discord', m.index, set.index + set[0].length);
    }
    for (const m of source.matchAll(SETTERS)) add('discord', m.index, m.index + m[0].length);
    return out.sort((a, b) => a.line - b.line);
}

/** The programs a file starts that open addresses by themselves. */
export function programsIn(raw) {
    const source = withoutComments(raw), found = new Set();
    for (const [name, pattern] of [
        ['yt-dlp', /['"`/]yt-dlp(?:['"`]|\s+-)/], ['ffmpeg', /(?:spawn|run|exec\w*)\)?\(\s*(?:[^()]{0,80}\W)?(?:['"`]ffmpeg\b|FFMPEG(?:_PATH)?\b|ffmpeg\b)/i], ['browser', /\b(?:chromium|puppeteer)\.launch\(/],
    ]) if (pattern.test(source)) found.add(name);
    return [...found];
}
