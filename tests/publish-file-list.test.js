/* What goes into the public copy (scripts/publish/build-file-list.mjs, .publishignore): a script that names one of the bot's servers stays private, everything else follows the hard rules; the retired film player stays private and nothing published needs it. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tool = path.join(root, 'scripts/publish/build-file-list.mjs');
const SERVER = '100000000000000042';
const REAL = String((BigInt(Date.UTC(2024, 4, 1) - 1420070400000) << 22n) + 730921n);   // an id as Discord makes them

test('scripts for one server, logs, keys and settings files are left out', () => {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-'));
    const put = (f, body) => { fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true }); fs.writeFileSync(path.join(src, f), body); return f; };
    const files = [put('scripts/setup-one.mjs', `const G = '${SERVER}';`), put('scripts/tool.mjs', "const EXAMPLE = '100000000000000001';"), put('scripts/long.mjs', `const n = '9${SERVER}9';`), put('core/a.js', `export const x = '${SERVER}';`), put('scripts/for-one.mjs', `const CHANNEL = '${REAL}';`), put('scripts/ours.mjs', "const OWNER = '365905620060340224';"), put('logs/x.log', 'x'), put('.env', 'A=1'), put('.env.example', 'A=')];
    const at = (n) => path.join(src, n); fs.writeFileSync(at('t0'), ''); fs.writeFileSync(at('ids.json'), JSON.stringify({ guildIds: [SERVER] }));
    const run = (...more) => { execFileSync(process.execPath, [tool, '--src', src, '--tracked', at('t0'), '--out', at('o0'), '--report', at('r.json'), ...more], { input: files.join('\0') + '\0', stdio: ['pipe', 'ignore', 'ignore'] }); return fs.readFileSync(at('o0'), 'utf8').split('\0').filter(Boolean); };
    assert.deepEqual(run('--server-ids', at('ids.json')), ['scripts/tool.mjs', 'scripts/long.mjs', 'core/a.js', 'scripts/ours.mjs', '.env.example']);
    const skipped = JSON.parse(fs.readFileSync(at('r.json'), 'utf8')).skipped_paths;
    assert.deepEqual(skipped['one-server-script'], ['scripts/setup-one.mjs']);
    assert.deepEqual(skipped['script-with-ids'], ['scripts/for-one.mjs'], 'a real id of anybody, with no list needed');
    assert.ok(run().includes('scripts/setup-one.mjs'), 'no list, no rule');
    fs.writeFileSync(at('scripts/letters.ttf'), Buffer.concat([Buffer.from([0, 1, 0, 0]), Buffer.from(` ${REAL} `)]));
    files.push('scripts/letters.ttf');
    assert.ok(run('--server-ids', at('ids.json')).includes('scripts/letters.ttf'), 'the bytes of a font are no id');
    assert.equal(spawnSync(process.execPath, [tool, '--src', src, '--tracked', at('t0'), '--out', at('o0'), '--report', at('r.json'), '--server-ids', at('gone.json')], { input: '' }).status, 2, 'a list that cannot be read stops the run');
    fs.rmSync(src, { recursive: true });
});

/** The paths .publishignore keeps out. It is gitignore syntax, so git answers, in an empty repository: the files need not exist. */
function keptOut(paths) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'publishignore-'));
    try {
        execFileSync('git', ['init', '-q', dir], { stdio: 'ignore' });
        const r = spawnSync('git', ['-C', dir, '-c', `core.excludesFile=${path.join(root, '.publishignore')}`, 'check-ignore', '--no-index', '-z', '--stdin'], { input: paths.join('\0') + '\0', encoding: 'utf8' });
        assert.ok(r.status === 0 || r.status === 1, r.stderr);
        return r.stdout.split('\0').filter(Boolean);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the retired film player and its helper scripts stay out of the public copy', () => {
    const retired = ['cinema/index.js', 'cinema/README.md', 'cinema/package.json', 'cinema/package-lock.json', 'cinema/encode.test.js',
        'scripts/cinema-bypass-screening.mjs', 'scripts/cinema-grant-vc.mjs', 'scripts/cinema-join-guild.mjs', 'scripts/_film-verify.mjs', 'scripts/_dv.mjs'];
    assert.deepEqual(keptOut(retired), retired);
    assert.deepEqual(keptOut(['handlers/cinema/state.js', 'commands/media/movie.js', 'core/activities/watch/sessions.js']), [], 'the film command itself is public');
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8'), /selfbot|discord-video-stream/i, 'its packages are not in the notices');
});

test('one-time scripts, copies left behind and the fixer\'s brief stay out; tools stay in', () => {
    const out = ['scripts/run-migration-103-and-setup.mjs', 'scripts/voice-clone-bear-legacy.mjs', 'scripts/voice-clone-bear-attest.mjs', 'scripts/pac/02-verify-gate-roles.js', 'scripts/lair/x.mjs', 'scripts/_x.js', 'scripts/.x.mjs',
        'scripts/autofix/BRIEF.md', 'events/messageDelete.js.tmp', 'events/webhooksUpdate.js.disabled', 'utils/ipv6-rotator.js.pre-newserver-20261120192858'];
    assert.deepEqual(keptOut(out), out);
    assert.deepEqual(keptOut(['scripts/autofix/apply.mjs', 'scripts/publish-github.sh', 'scripts/ci/check-deps.mjs', '.env.example', 'desktop/studio/test/fixtures/electron-import/voice/downloads/model.part']), []);
});

test('what the public copy runs is all in it: the listed tests, what they import, and the folders its workflow installs', () => {
    const tests = fs.readFileSync(path.join(root, 'tests/ci-list.txt'), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const imports = tests.flatMap((t) => [...fs.readFileSync(path.join(root, t), 'utf8').matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)]
        .map((m) => path.posix.join(path.posix.dirname(t), m[1])).filter((f) => !f.startsWith('..')));
    assert.ok(tests.length > 500 && imports.length > 500);
    const needed = [...new Set([...tests, ...imports])];
    assert.deepEqual(keptOut(needed), []);
    // The files a test reads: in the nightly run of 30 December 2026 a font and a text were missing in the public copy.
    const read = [...new Set(tests.flatMap((t) => [...fs.readFileSync(path.join(root, t), 'utf8').matchAll(/readFileSync\(path\.join\(\w+, '([\w./-]+)'\)/g)].map((m) => m[1])))].filter((f) => fs.existsSync(path.join(root, f)));
    assert.ok(read.includes('docs/twitch-review/listing.md') && read.length > 50, `${read.length} files`);
    assert.deepEqual(keptOut(read), []);
    needed.push(...read.filter((f) => f.startsWith('scripts/')), 'scripts/site-shots/fonts/TwemojiMozilla-0.7.0.ttf');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-')), at = (n) => path.join(tmp, n);
    fs.writeFileSync(at('t0'), '');
    execFileSync(process.execPath, [tool, '--src', root, '--tracked', at('t0'), '--out', at('o0'), '--report', at('r.json')], { input: needed.join('\0') + '\0', stdio: ['pipe', 'ignore', 'ignore'] });
    const { vanished, ...left } = JSON.parse(fs.readFileSync(at('r.json'), 'utf8')).skipped_paths;   // vanished: paths inside a test's own examples
    assert.deepEqual(left, {}, 'put made-up ids into a script that a test needs');
    fs.rmSync(tmp, { recursive: true });
    const workflow = path.join(root, '.github/workflows/ci.yml');
    const loop = fs.readFileSync(workflow, 'utf8').match(/for d in ([\w. -]+); do/);
    assert.ok(loop, 'the loop over the side services');
    assert.deepEqual(keptOut(loop[1].trim().split(/\s+/).map((d) => `${d}/package-lock.json`)), []);
    for (const f of [workflow, path.join(root, 'scripts/publish/publish-cron.sh')]) assert.match(fs.readFileSync(f, 'utf8'), /--test-force-exit [^\n]*--import \.\/tests\/fixtures\/flush-before-exit\.js/, f);
    // Both runs of the tests, GitHub's and ours at night, have the packages of the parts the tests load.
    assert.doesNotMatch(fs.readFileSync(workflow, 'utf8'), /rm -rf [^\n]*(?:dashboard|stream-relay)\/node_modules/);
    assert.match(fs.readFileSync(path.join(root, 'scripts/publish/publish-cron.sh'), 'utf8'), /for d in dashboard stream-relay; do \(cd "\$d" && npm ci /);
});

test('the publish script passes the list, and nothing at start-up repairs a single server any more', () => {
    assert.match(fs.readFileSync(path.join(root, 'scripts/publish-github.sh'), 'utf8'), /--server-ids "\$SRC\/data\/guild-ids\.json"/);
    assert.doesNotMatch(fs.readFileSync(path.join(root, 'index.js'), 'utf8'), /import\('\.\/scripts\//);
});

test('config/private stays out of the public copy, and the code runs without it', async () => {
    assert.deepEqual(keptOut(['config/private/values.js', 'config/private/takeover-profiles.js', 'core/private-values.js']), ['config/private/values.js', 'config/private/takeover-profiles.js']);
    // The loader in a folder of its own: no config/private beside it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'private-'));
    const at = path.join(dir, 'core/private-values.js');
    fs.mkdirSync(path.dirname(at)); fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}'); fs.copyFileSync(path.join(root, 'core/private-values.js'), at);
    const { privateValue, privateFile } = await import(pathToFileURL(at).href);
    assert.deepEqual([privateValue('staffIntro', { roles: [] }), privateValue('anything'), await privateFile('takeover-profiles.js')], [{ roles: [] }, null, {}]);
    // Nobody reads the folder around the loader: such an import would stop the public copy at its start.
    const list = execFileSync('git', ['-C', root, 'grep', '-lE', 'config/private/', '--', '*.js', '*.mjs'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    for (const f of list) assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /(?:from|import)\s*\(?\s*['"][^'"]*config\/private\//, f);
});

/** An id as Discord gives them out, not made up: a time since 2015, and the worker part that made-up ids of ours leave at 0. */
const looksReal = (id) => { const n = BigInt(id), t = Number((n >> 22n) + 1420070400000n); return t > Date.UTC(2015, 3) && t < Date.now() && ((n >> 12n) & 1023n) !== 0n && !/0{6,}|(\d)\1{6,}|1234567|7654321|9876543|(\d\d)\2{4,}|(\d\d\d)\3{3,}/.test(id); };
const PUBLIC_IDS = {
    '365905620060340224': 'the owner', '685127470625980501': 'the co-admin', '1409904443125665875': 'our application', '175928847299117063': 'the example in Discord\'s documentation',
    '1130157682435821678': 'a bot on the comparison pages', '530082442967646230': 'a bot on the comparison pages',
};

test('no real id of a server, a channel, a role or a person in what is published (29 December 2026)', () => {
    const bots = new Set(['core/takeover-bots.js', 'core/global-ban-confidence.js', 'core/bot-retirement.js', 'core/takeover-profile.js']);   // public bots by their id
    const known = new Set([...bots].flatMap((f) => fs.readFileSync(path.join(root, f), 'utf8').match(/(?<!\d)\d{17,19}(?!\d)/g) ?? []));
    const files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter((f) => /\.(js|mjs|cjs|ejs|json|html|css|sh|yml|sql)$/.test(f) && !/vendor\/|package-lock|\.min\.js$|^scripts\/(?!ci|publish|site-shots|theme-audit|lib)|^data\//.test(f));
    const out = new Set(keptOut(files)), found = [];
    for (const f of files) {
        if (out.has(f) || !fs.existsSync(path.join(root, f))) continue;
        for (const [id] of fs.readFileSync(path.join(root, f), 'utf8').matchAll(/(?<![\d.\w])\d{17,19}(?![\d\w])/g)) if (looksReal(id) && !known.has(id) && !PUBLIC_IDS[id]) found.push(`${f}: ${id}`);
    }
    assert.deepEqual([...new Set(found)], [], 'use a made-up id such as 100000000000000001, a setting in the database, or config/private/values.js');
});
