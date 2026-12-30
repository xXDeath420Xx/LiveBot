#!/usr/bin/env node
/*
 * scripts/renovate/check-small.mjs <base> <candidate>: may this update go to main without a person? Run by scripts/deploy.sh small-updates
 * in a tree of main, so that an update cannot bring its own rules. Renovate picks what goes into the update; this looks at the result, above
 * all at the lock file, where a small update can bring other packages along. Prints why not, and exits 1.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const { SMALL, FILES, MIN_AGE_DAYS, isHeart } = createRequire(import.meta.url)('./small-packages.cjs');
const numbers = (v) => /^[~^]?(\d+)\.(\d+)\.(\d+)$/.exec(v ?? '')?.slice(1).map(Number) ?? null;
const newer = (a, b) => { const i = a.findIndex((n, k) => n !== b[k]); return i >= 0 && b[i] > a[i]; };

/**
 * @param {{ files: string[], before: object, after: object }} change  the files it touches, and the parsed ones of FILES by name
 * @returns {{ problems: string[], packages: string[] }}  packages: what is new in the lock files, as name@version
 */
export function judge({ files, before, after }) {
    const problems = files.filter((f) => !FILES.includes(f)).map((f) => `it changes ${f}`);
    const packages = new Set();
    let updates = 0;
    for (const file of files.filter((f) => FILES.includes(f))) {
        const a = before[file] ?? {}, b = after[file] ?? {};
        if (file.endsWith('package.json')) {
            const rest = ({ dependencies, devDependencies, ...other }) => other;
            if (!isDeepStrictEqual(rest(a), rest(b))) problems.push(`${file}: more than versions changes`);
            for (const kind of ['dependencies', 'devDependencies']) {
                const [x, y] = [a[kind] ?? {}, b[kind] ?? {}];
                for (const name of new Set([...Object.keys(x), ...Object.keys(y)])) {
                    if (x[name] === y[name]) continue;
                    updates++;
                    const [was, is] = [numbers(x[name]), numbers(y[name])];
                    if (!SMALL.includes(name)) problems.push(`${name} is not a small package`);
                    else if (!was || !is) problems.push(`${name}: ${x[name] ?? 'nothing'} to ${y[name] ?? 'nothing'}`);
                    else if (was[0] !== is[0] || was[0] === 0 || !newer(was, is)) problems.push(`${name}: ${x[name]} to ${y[name]} is no small step`);
                }
            }
            continue;
        }
        const [x, y] = [a.packages ?? {}, b.packages ?? {}];
        for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
            if (!key || isDeepStrictEqual(x[key], y[key])) continue;
            const [was, is] = [x[key], y[key]];
            const name = is?.name ?? key.split('node_modules/').pop();
            if (isHeart(name) && (was?.version !== is?.version || was?.integrity !== is?.integrity)) { problems.push(`it touches ${name}: ${was?.version ?? 'nothing'} to ${is?.version ?? 'nothing'}`); continue; }
            if (!is) continue;
            if (was?.version === is.version && was.integrity !== is.integrity) problems.push(`${name}@${is.version} has other content than before`);
            if (was?.version === is.version && was.integrity === is.integrity) continue;
            if (!is.resolved?.startsWith('https://registry.npmjs.org/') || !is.integrity) problems.push(`${name} does not come from the npm registry`);
            if (is.hasInstallScript) problems.push(`${name} runs a program when it is installed`);
            packages.add(`${name}@${is.version}`);
        }
    }
    if (!updates) problems.push('it updates no package of ours');
    return { problems, packages: [...packages] };
}

/** The ones that are younger than two weeks, or whose age nobody knows. */
export async function tooYoung(packages, { published, now = Date.now() }) {
    const out = [];
    for (const id of packages) {
        const at = id.lastIndexOf('@');
        const day = Date.parse(await published(id.slice(0, at), id.slice(at + 1)).catch(() => null) ?? '');
        if (!(now - day >= MIN_AGE_DAYS * 86_400_000)) out.push(`${id} is ${Number.isNaN(day) ? 'of unknown age' : `${Math.floor((now - day) / 86_400_000)} days old`}`);
    }
    return out;
}

const fromRegistry = async (name, version) => {
    const res = await fetch(`https://registry.npmjs.org/${name.replace('/', '%2f')}`, { signal: AbortSignal.timeout(20_000) });
    return res.ok ? (await res.json()).time?.[version] : null;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [base, candidate] = process.argv.slice(2);
    const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 27 });
    const parsed = (sha) => Object.fromEntries(FILES.map((f) => { try { return [f, JSON.parse(git('show', `${sha}:${f}`))]; } catch { return [f, null]; } }));
    const files = git('diff', '--name-only', '--no-renames', base, candidate).split('\n').filter(Boolean);
    const { problems, packages } = judge({ files, before: parsed(base), after: parsed(candidate) });
    if (!problems.length) problems.push(...await tooYoung(packages, { published: fromRegistry }));
    if (problems.length) { console.log(problems.slice(0, 12).join('; ')); process.exit(1); }
    console.log(packages.join(', '));
}
