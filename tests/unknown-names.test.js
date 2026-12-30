// Every name the code uses has to exist. A name that is declared nowhere only fails when its line runs, which is often the error path: nine save buttons
// that never answered, a trivia game that never showed its result, four Throne commands that kept "thinking" (audit, 2026-12-29). TypeScript's checker
// knows; comments are left out (types named in them are for readers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '..');
const ts = createRequire(import.meta.url)('typescript');
const TOPS = ['core', 'commands', 'dashboard', 'events', 'handlers', 'interactions', 'jobs', 'services', 'utils', 'stream-relay', 'cf-jellyfin'];
const NO_SUCH_NAME = new Set([2304, 2552, 18004]);
const GLOBALS = 'declare var process: any, Buffer: any, global: any, require: any, module: any, exports: any, __dirname: string, __filename: string, setImmediate: any, clearImmediate: any;\n'
    + 'interface ImportMeta { url: string; dirname: string; filename: string; resolve: any }';

function* files(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (['node_modules', 'public', 'dist', 'data'].includes(e.name) || e.name.startsWith('.')) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) yield* files(p); else if (/\.(js|mjs|cjs)$/.test(e.name)) yield p;
    }
}

export function unknownNames(list, extra = {}) {
    const options = { allowJs: true, checkJs: true, noEmit: true, noResolve: true, skipLibCheck: true, target: 99, module: 99, lib: ['lib.esnext.full.d.ts'], types: [], strict: false };
    const host = ts.createCompilerHost(options); const own = { '/globals.d.ts': GLOBALS, ...extra };
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (name, target, ...rest) => (name in own ? ts.createSourceFile(name, own[name], target, true) : read(name, target, ...rest));
    const program = ts.createProgram(['/globals.d.ts', ...list], options, host);
    const out = [];
    for (const f of list) {
        const sf = program.getSourceFile(f);
        for (const d of program.getSemanticDiagnostics(sf)) {
            if (!NO_SUCH_NAME.has(d.code)) continue;
            const { line } = sf.getLineAndCharacterOfPosition(d.start); const text = sf.text.split(/\r?\n/)[line];
            if (/^\s*(\*|\/\*\*|\/\/)/.test(text)) continue;
            out.push(`${path.relative(ROOT, f)}:${line + 1} ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
        }
    }
    return out;
}

test('the check sees a name that exists nowhere, and not one from another file or the platform', () => {
    const bad = unknownNames(['/a.js'], { '/a.js': "import { ok } from './b.js';\n/** @param {Guild} g */\nexport function f(g) { try { const id = g.id; return ok(id); } catch { return setTimeout(() => id, Buffer.alloc(1).length); } }\n" });
    assert.equal(bad.length, 1); assert.match(bad[0], /:3 .*'id'/);
});

test('no file uses a name that exists nowhere', () => {
    const list = [path.join(ROOT, 'index.js')];
    for (const top of TOPS) if (fs.existsSync(path.join(ROOT, top))) list.push(...files(path.join(ROOT, top)));
    assert.ok(list.length > 1500, `${list.length} files`);
    assert.deepEqual(unknownNames(list), []);
});
