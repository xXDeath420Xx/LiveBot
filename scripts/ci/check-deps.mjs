#!/usr/bin/env node
// scripts/ci/check-deps.mjs: every package a server-side file imports must be DECLARED in its nearest package.json
// and INSTALLED after `npm ci`. Catches the 2026-11-21 express-rate-limit class of bug (imported by a route,
// never declared: it worked only where it happened to be installed, and the next restart would have crashed).
//   node scripts/ci/check-deps.mjs            (after npm ci in . dashboard stream-relay cf-jellyfin)
// Scans tracked .js/.mjs/.cjs under the packages production runs from. Browser code (public/, frontend/), desktop/
// (Studio is built separately) and docs/ are skipped. scripts/ci/check-deps-allow.txt ("<package> <file-glob>
// # reason") waives the "declared" rule for the 2026-11-21 baseline of transitive imports; "installed" always holds.
import fs from 'fs';
import path from 'path';
import { builtinModules } from 'module';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const root = path.resolve(process.env.CF_CHECK_DEPS_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
const PACKAGES = ['.', 'dashboard', 'stream-relay', 'cf-jellyfin'];
const SKIP = /(^|\/)(node_modules|public|frontend|desktop|docs|cinema|windrose-agent|services\/certifried-extension|vendor|dist|build)\//;
const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));

function globRe(glob) { // ** = any path, * = one path segment
    let re = '';
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; }
        else if (c === '*') re += '[^/]*';
        else re += /[A-Za-z0-9_/-]/.test(c) ? c : `[${c}]`;
    }
    return new RegExp(`^${re}$`);
}
const allow = [];
const allowFile = path.join(root, 'scripts', 'ci', 'check-deps-allow.txt');
if (fs.existsSync(allowFile)) {
    for (const line of fs.readFileSync(allowFile, 'utf8').split('\n')) {
        const [pkg, glob] = line.replace(/#.*/, '').trim().split(/\s+/);
        if (pkg && glob) allow.push({ pkg, re: globRe(glob) });
    }
}
const files = execFileSync('git', ['-C', root, 'ls-files', '*.js', '*.mjs', '*.cjs'], { encoding: 'utf8' })
    .split('\n').filter((f) => f && !SKIP.test(f));

const manifests = new Map();
function manifestFor(file) { // nearest package.json among PACKAGES
    let dir = path.dirname(file);
    while (true) {
        const rel = dir === '.' ? '.' : dir;
        if (PACKAGES.includes(rel)) {
            if (!manifests.has(rel)) {
                const pj = JSON.parse(fs.readFileSync(path.join(root, rel, 'package.json'), 'utf8'));
                manifests.set(rel, new Set(Object.keys({ ...pj.dependencies, ...pj.devDependencies, ...pj.optionalDependencies, ...pj.peerDependencies })));
            }
            return rel;
        }
        if (dir === '.' || dir === '') return null;
        dir = path.dirname(dir);
    }
}
function installed(name, fromDir) {
    let dir = path.join(root, fromDir);
    while (dir.startsWith(root)) {
        if (fs.existsSync(path.join(dir, 'node_modules', name, 'package.json'))) return true;
        const up = path.dirname(dir); if (up === dir) break; dir = up;
    }
    return false;
}
const RE = /(?:^|[^.\w$])(?:import\s*(?:[\w*{}\s,$]+\s*from\s*)?|export\s*[\w*{}\s,$]+\s*from\s*|import\s*\(\s*|require\s*\(\s*)(['"])([^'"\s]+)\1/g;
const problems = [];
const seen = new Set();
let imports = 0;
for (const f of files) {
    const pkgDir = manifestFor(f);
    if (!pkgDir) continue;
    let src = fs.readFileSync(path.join(root, f), 'utf8');
    src = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, ''); // drop comments
    for (const m of src.matchAll(RE)) {
        const spec = m[2];
        if (spec.startsWith('.') || spec.startsWith('/') || /^[a-z]+:/.test(spec) && !spec.startsWith('node:') || builtins.has(spec) || builtins.has(spec.split('/')[0])) continue;
        if (spec.startsWith('node:')) continue;
        if (!/^(@[\w.-]+\/)?[\w.-]+/.test(spec)) continue; // template pieces etc.
        const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        imports++;
        // node resolves upward, so a package declared in an enclosing package (dashboard/ -> root) also counts.
        // An allow-list entry waives "declared" only: the package must still be installed.
        manifestFor('package.json');
        const declared = [...manifests.keys()].some((d) => (d === '.' || pkgDir === d || pkgDir.startsWith(d + '/')) && manifests.get(d).has(name))
            || allow.some((a) => a.pkg === name && a.re.test(f));
        if (seen.has(`${f} ${name}`)) continue;
        seen.add(`${f} ${name}`);
        const inst = installed(name, path.dirname(f));
        if (!declared || !inst) problems.push(`${f}: '${name}' ${!declared ? `is not declared in ${pkgDir === '.' ? '' : pkgDir + '/'}package.json` : ''}${!declared && !inst ? ' and ' : ''}${!inst ? 'is not installed' : ''}`);
    }
}
console.log(`check-deps: ${files.length} files, ${imports} package imports checked`);
if (problems.length) {
    console.log(`${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
    console.log('Declare the package (pinned, exact version) in that package.json, or list a runtime-optional import in scripts/ci/check-deps-allow.txt.');
    process.exit(1);
}
