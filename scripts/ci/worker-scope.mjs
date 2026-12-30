#!/usr/bin/env node
/**
 * Does this change need a restart of the custom-bot workers (pm2 app cf-bots: index.js startWorker)?
 *
 *   node scripts/ci/worker-scope.mjs OLD NEW    "restart <why>" or "skip <why>"; exit 0
 *   node scripts/ci/worker-scope.mjs --list     every file a worker can load, one per line
 *
 * scripts/deploy.sh asks it on every promote that restarts the main bot. The workers run no dashboard, so a change that
 * only the dashboard loads leaves the custom bots online (each restart takes them all offline for about 20 seconds).
 *
 * It follows the code rather than a folder list: from index.js (without the dashboard, which only the main bot process
 * starts) and everything loaded by folder, through every quoted path that resolves to a file of the repository, in an
 * import, a join() or a plain string. An import with a computed part counts as every file under its fixed part, and a
 * file that lists a folder and imports what it finds counts as loading its own folder. What it cannot place (data, locales, package files, anything outside the folders below) means a restart.
 * tests/worker-scope.test.js loads the workers' commands and events for real and fails if one file is missing here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const CODE = /\.(?:js|mjs|cjs)$/;
/** Loaded by folder (index.js loadCommands / loadEvents, managers, schedulers). */
export const BY_FOLDER = ['commands/', 'events/', 'handlers/', 'interactions/', 'jobs/'];
/** Started by the main bot process only (index.js main(), never startWorker()). */
export const MAIN_ONLY = new Set(['dashboard/server.js']);
/** Folders whose files are never part of a bot process unless the walk reaches them. */
const PLACED = /^(?:core|utils|services|dashboard|stream-relay|cf-jellyfin|cinema|frontend|desktop|windrose-agent)\//;
const NEVER = /^(?:tests|docs|desktop|migrations|ops|\.forgejo|\.github|scripts\/ci|scripts\/internal-git)\/|^scripts\/deploy\.sh$|\.md$/;

const posix = path.posix;

/** Files of the repository that the quoted strings of `src` (the text of file `from`) point to. */
export function referenced(from, src, files, dirs) {
    const out = new Set();
    const add = (p) => {
        const base = posix.normalize(p).replace(/^(?:\.\.\/)+/, '');
        for (const c of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.json`, `${base}/index.js`]) if (files.has(c)) { out.add(c); return true; }
        return false;
    };
    const under = (p) => {
        const dir = posix.normalize(p).replace(/^(?:\.\.\/)+/, '').replace(/\/?$/, '/');
        if (dir !== './' && dir !== '/' && dirs.has(dir)) for (const f of files) if (f.startsWith(dir)) out.add(f);
    };
    const here = posix.dirname(from);
    // import(`../content/guides/${slug}.js`): everything under the fixed part
    for (const m of src.matchAll(/(?:import|require|URL|Worker|fork|spawn)\s*\(\s*`([^`$]*)\$\{/g)) {
        const dir = m[1].slice(0, m[1].lastIndexOf('/') + 1);
        if (dir) { under(posix.join(here, dir)); if (!dir.startsWith('.')) under(dir); }
    }
    if (/\breaddir(?:Sync)?\s*\(/.test(src) && /\bimport\s*\(\s*[^'"`\s)]/.test(src)) under(here);
    for (const m of src.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) {
        const s = m[2];
        if (!/^[\w@./-]+$/.test(s) || !s.includes('/') || !/[\w-]/.test(s)) continue;
        if (s.startsWith('.')) add(posix.join(here, s));
        add(s.replace(/^\/+/, ''));
    }
    // join(ROOT, 'dashboard', 'views', 'report.ejs')
    for (const m of src.matchAll(/['"]([\w.-]+)['"](?:\s*,\s*['"][\w./-]+['"])+/g)) {
        const parts = [...m[0].matchAll(/['"]([\w./-]+)['"]/g)].map((x) => x[1]);
        for (let i = 0; i < parts.length - 1; i++) for (let j = parts.length; j > i + 1; j--) {
            const p = parts.slice(i, j).join('/');
            if (add(p) || add(posix.join(here, p))) break;
        }
    }
    return out;
}

/** Every file a custom-bot worker can load. */
export function workerFiles(list, read) {
    const files = new Set(list);
    const dirs = new Set();
    for (const f of files) for (let d = posix.dirname(f); d !== '.'; d = posix.dirname(d)) dirs.add(`${d}/`);
    const seen = new Set();
    const todo = [...files].filter((f) => f === 'index.js' || (CODE.test(f) && BY_FOLDER.some((d) => f.startsWith(d))));
    while (todo.length) {
        const f = todo.pop();
        if (seen.has(f) || MAIN_ONLY.has(f)) continue;
        seen.add(f);
        if (!CODE.test(f)) continue;
        for (const r of referenced(f, read(f), files, dirs)) if (!seen.has(r) && !/^(?:tests|docs|desktop)\//.test(r)) todo.push(r);
    }
    return seen;
}

/** The changed files that need the workers restarted. */
export function needing(changed, loaded) {
    return changed.filter((f) => {
        if (loaded.has(f)) return true;
        if (NEVER.test(f) || MAIN_ONLY.has(f)) return false;
        if (/(?:^|\/)package(?:-lock)?\.json$/.test(f)) return true;
        return !PLACED.test(f);      // in a folder the walk covers and not reached: nothing a worker runs loads it
    });
}

function main(args) {
    const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean);
    const list = git('ls-files');
    const loaded = workerFiles(list, (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } });
    if (args[0] === '--list') { console.log([...loaded].sort().join('\n')); return; }
    if (args.length !== 2) throw new Error('usage: worker-scope.mjs OLD NEW');
    if (loaded.size < 500 || !loaded.has('core/bot-manager.js')) throw new Error(`only ${loaded.size} files found from index.js; not trusting that`);
    // Old and new name of a moved file both count.
    const changed = git('diff', '--name-only', '--no-renames', args[0], args[1]);
    const need = needing(changed, loaded);
    console.log(need.length ? `restart ${need.length} of ${changed.length} changed file(s) are loaded by the custom bots, e.g. ${need[0]}`
        : `skip none of the ${changed.length} changed file(s) is loaded by the custom bots`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
