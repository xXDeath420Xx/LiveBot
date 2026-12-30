/*
 * scripts/ci/worker-scope.mjs decides whether a deploy leaves the custom bots online. If it missed a file they load, they
 * would run old code until the next restart, so the main test loads every command and event for real (no login, no
 * database) and compares what Node resolved with what the script found.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { referenced, workerFiles, needing, MAIN_ONLY } from '../scripts/ci/worker-scope.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n').filter(Boolean);
const loaded = workerFiles(tracked, (f) => { try { return fs.readFileSync(path.join(root, f), 'utf8'); } catch { return ''; } });

test('every file Node loads for the commands, events and bot managers is in the scope', () => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'worker-scope-')), 'files');
    const hook = `import fs from 'node:fs'; export async function resolve(s, c, n) { const r = await n(s, c); if (r.url.startsWith('file:')) fs.appendFileSync(${JSON.stringify(out)}, decodeURIComponent(new URL(r.url).pathname) + '\\n'); return r; }`;
    const code = `import { register } from 'node:module'; import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
        register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(hook)}));
        const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []));
        let n = 0;
        for (const f of [...walk('commands'), ...walk('events'), 'core/bot-manager.js', 'core/bot-workers.js', 'core/bot-bridge/server.js', 'core/bot-bridge/consumer.js', 'core/emoji-hunt-manager.js']) { await import(pathToFileURL(path.resolve(f)).href); n++; }
        console.log('LOADED ' + n); process.exit(0);`;
    const said = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
        cwd: root, encoding: 'utf8', timeout: 110_000, stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, NODE_ENV: 'test', CF_OFFLINE_MODE: '1', BOT_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') },
    });
    assert.ok(Number(said.match(/LOADED (\d+)/)?.[1]) > 250, said.slice(-300));
    const real = [...new Set(fs.readFileSync(out, 'utf8').split('\n').filter((f) => f.startsWith(root) && !f.includes('/node_modules/')).map((f) => f.slice(root.length)))];
    assert.ok(real.length > 800, `${real.length} repository files loaded`);
    assert.deepEqual(real.filter((f) => !loaded.has(f)), [], 'loaded by the custom bots but not found by scripts/ci/worker-scope.mjs');
});

test('what restarts the custom bots, and what leaves them online', () => {
    const restart = (f) => needing([f], loaded).length > 0;
    for (const f of ['index.js', 'core/bot-manager.js', 'utils/db.js', 'commands/info/server.js', 'events/messageCreate.js', 'dashboard/services/windrose-client.js',
        'dashboard/views/twitch-integrity-report.ejs', 'locales/en.json', 'package.json', 'package-lock.json', 'dashboard/package-lock.json', 'ecosystem.config.cjs', 'something-new.bin']) {
        assert.equal(restart(f), true, f);
    }
    for (const f of ['dashboard/server.js', 'dashboard/routes/features/self-promo.js', 'dashboard/views/manage-tailwind.ejs', 'dashboard/public/css/cf-settings.css',
        'tests/a.test.js', 'docs/x.md', 'AGENTS.md', 'scripts/deploy.sh', 'services/edge/run.js', 'migrations/999_new.js']) {
        assert.equal(restart(f), false, f);
    }
    assert.deepEqual([...MAIN_ONLY], ['dashboard/server.js']);
    assert.match(fs.readFileSync(path.join(root, 'index.js'), 'utf8').match(/async function startWorker\(\) \{[\s\S]*?\n\}/)[0], /^(?![\s\S]*dashboard\/server)/, 'a worker never starts the dashboard');
});

test('how a path is found: imports, join(), a computed import, a folder that imports what it lists; not a bare "./"', () => {
    const files = new Set(['core/a.js', 'core/b.js', 'core/x/index.js', 'core/packs/one.js', 'core/packs/two.js', 'dashboard/views/r.ejs', 'dashboard/routes/z.js', 'data/list.json']);
    const dirs = new Set(['core/', 'core/x/', 'core/packs/', 'dashboard/', 'dashboard/views/', 'dashboard/routes/', 'data/']);
    const from = (src, f = 'core/a.js') => [...referenced(f, src, files, dirs)].sort();
    assert.deepEqual(from("import b from './b.js'; const x = await import('./x');"), ['core/b.js', 'core/x/index.js']);
    assert.deepEqual(from("import('../dashboard/routes/z.js')"), ['dashboard/routes/z.js']);
    assert.deepEqual(from("path.join(ROOT, 'dashboard', 'views', 'r.ejs')"), ['dashboard/views/r.ejs']);
    assert.deepEqual(from('await import(`./packs/${name}.js`)'), ['core/packs/one.js', 'core/packs/two.js']);
    assert.deepEqual(from("for (const f of fs.readdirSync(dir)) await import(f);", 'core/packs/one.js'), ['core/packs/one.js', 'core/packs/two.js']);
    assert.deepEqual(from("new Worker('core/b.js'); read('data/list.json')"), ['core/b.js', 'data/list.json']);
    assert.deepEqual(from("if (p.startsWith('./') || p === '/') return `${a}/${b}`;"), []);
});
