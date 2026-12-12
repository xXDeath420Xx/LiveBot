'use strict';
/*
 * "Run a program on your PC" (src/main/programs.js, 0.2.11): only a program on Studio's own list runs, by name; the server's
 * words are never a path or an argument; refusals, the rate limit, .bat through cmd.exe without a shell, the 'run'
 * capability and the activity label. On Windows a real program from the list is started (where.exe, which exits at once).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { validateProgram, createProgramRunner } = require('../src/main/programs');
const { createRouter } = require('../src/main/router');
const { ACTION_LABELS, summarise } = require('../src/main/labels');

function fakeSpawn() {
    const calls = [];
    const spawnImpl = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        const c = new EventEmitter();
        c.pid = 4242;
        c.unref = () => { c.unrefed = true; };
        setImmediate(() => c.emit('spawn'));
        return c;
    };
    return { calls, spawnImpl };
}
const EXE = process.platform === 'win32' ? 'C:\\Tools\\clip editor\\editor.exe' : '/tools/editor.exe';
const BAT = process.platform === 'win32' ? 'C:\\Tools\\scene.bat' : '/tools/scene.bat';

test('validateProgram: name, an absolute .exe/.bat/.cmd that exists, fixed arguments', () => {
    const exists = () => true;
    const ok = validateProgram({ name: '  Clip   editor ', path: EXE, args: '--open "my clips" -x' }, { exists });
    assert.equal(ok.ok, true);
    assert.equal(ok.value.name, 'Clip editor');
    assert.deepEqual(ok.value.args, ['--open', 'my clips', '-x']);
    assert.match(ok.value.id, /^[a-f0-9]{12}$/);
    assert.equal(validateProgram({ name: 'x', path: 'editor.exe' }, { exists }).ok, false, 'a relative path');
    assert.match(validateProgram({ name: 'x', path: EXE.replace('.exe', '.ps1') }, { exists }).error, /\.exe/);
    assert.match(validateProgram({ name: 'x', path: EXE }, { exists: () => false }).error, /not there/);
    assert.equal(validateProgram({ name: 'rm -rf /;', path: EXE }, { exists }).ok, false, 'names are plain');
    assert.equal(validateProgram({ name: 'x', path: EXE, args: ['a\nb'] }, { exists }).ok, false);
});

test('run: only listed names; the list decides the file and arguments; refusals and the rate limit', async () => {
    const f = fakeSpawn();
    let t = 0;
    const list = [{ id: 'aaaaaaaaaaaa', name: 'Clip editor', path: EXE, args: ['--open'] }, { id: 'bbbbbbbbbbbb', name: 'Scene', path: BAT, args: ['one'] }];
    const r = createProgramRunner({ getList: () => list, spawnImpl: f.spawnImpl, exists: (p) => p !== '/gone', now: () => t });
    assert.deepEqual(await r.run({ program: 'clip EDITOR' }), { program: 'Clip editor', pid: 4242 });
    assert.deepEqual([f.calls[0].cmd, f.calls[0].args, f.calls[0].opts.shell, f.calls[0].opts.detached], [EXE, ['--open'], false, true]);
    await r.run({ program: 'Scene', args: ['--evil'], path: 'C:\\Windows\\System32\\cmd.exe' });
    assert.deepEqual(f.calls[1].args.slice(0, 4), ['/d', '/c', BAT, 'one'], '.bat through cmd.exe; extra params from the server are ignored');
    assert.equal(f.calls[1].args.length, 4);
    await assert.rejects(() => r.run({ program: 'notepad' }), (e) => e.code === 'not_allowed');
    await assert.rejects(() => r.run({ program: 'C:\\Windows\\System32\\calc.exe' }), (e) => e.code === 'bad_params');
    await assert.rejects(() => r.run({}), (e) => e.code === 'bad_params');
    list.push({ id: 'cccccccccccc', name: 'Gone', path: '/gone', args: [] });
    await assert.rejects(() => r.run({ program: 'Gone' }), (e) => e.code === 'not_found');
    for (let i = 0; i < 8; i++) await r.run({ program: 'Clip editor' });
    await assert.rejects(() => r.run({ program: 'Clip editor' }), (e) => e.code === 'rate');
    t += 61_000;
    await r.run({ program: 'Clip editor' });
    assert.equal(f.calls.length, 11);
});

test('system.run through the router: capability run, plain errors, the activity label', async () => {
    const f = fakeSpawn();
    const runner = createProgramRunner({ getList: () => [{ id: 'aaaaaaaaaaaa', name: 'Clip editor', path: EXE, args: [] }], spawnImpl: f.spawnImpl, exists: () => true });
    const router = createRouter({ obs: {}, sound: {}, library: {}, keys: {}, extra: { 'system.run': (p) => runner.run(p) } });
    assert.ok(router.capabilities().includes('run'));
    assert.equal((await router.run('system.run', { program: 'Clip editor' })).ok, true);
    const no = await router.run('system.run', { program: 'Calculator' });
    assert.equal(no.ok, false);
    assert.match(no.error, /^not_allowed: "Calculator" is not in Studio's list/);
    assert.equal(ACTION_LABELS['system.run'], 'Run a program');
    assert.equal(summarise('system.run', { program: 'Clip editor' }), 'Clip editor');
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    assert.match(main, /'system\.run': \(p\) => programRunner\.run\(p \|\| \{\}\)/);
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'index.html'), 'utf8');
    assert.match(html, /Programs it may run/);
});

test('a real program from the list starts on Windows', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
    const exe = path.join(process.env.WINDIR || 'C:\\Windows', 'System32', 'where.exe');
    const v = validateProgram({ name: 'Where', path: exe, args: 'where' });
    assert.equal(v.ok, true);
    const r = createProgramRunner({ getList: () => [v.value] });
    const out = await r.run({ program: 'where' });
    assert.equal(out.program, 'Where');
    assert.ok(Number.isInteger(out.pid));
    assert.ok(fs.existsSync(os.tmpdir()));
});

// ── Task 2.10b (R20b): in the CertiFried Studio app the app starts the program from its own process ──
test('R20b: with launch/runScript (the app), an .exe goes to launch and a .bat/.cmd to runScript; spawn is never used', async () => {
    const f = fakeSpawn();
    const calls = [];
    const launch = async (o) => { calls.push(['launch', o]); return { pid: 11 }; };
    const runScript = async (o) => { calls.push(['runScript', o]); return { pid: 22 }; };
    const CMD = BAT.replace('.bat', '.cmd');
    const list = [{ id: 'aaaaaaaaaaaa', name: 'Clip editor', path: EXE, args: ['--open'] }, { id: 'bbbbbbbbbbbb', name: 'Scene', path: BAT, args: ['one', 'two words'] },
        { id: 'cccccccccccc', name: 'Other', path: CMD, args: [] }];
    const r = createProgramRunner({ getList: () => list, spawnImpl: f.spawnImpl, exists: () => true, launch, runScript });
    assert.deepEqual(await r.run({ program: 'Clip editor' }), { program: 'Clip editor', pid: 11 });
    assert.deepEqual(await r.run({ program: 'scene', args: ['--evil'] }), { program: 'Scene', pid: 22 });
    assert.deepEqual(await r.run({ program: 'Other' }), { program: 'Other', pid: 22 });
    assert.deepEqual(calls, [
        ['launch', { file: EXE, args: ['--open'], cwd: path.dirname(EXE), hidden: false }],
        ['runScript', { file: BAT, args: ['one', 'two words'], cwd: path.dirname(BAT) }],
        ['runScript', { file: CMD, args: [], cwd: path.dirname(CMD) }],
    ], 'the list decides file, arguments and folder; never cmd.exe from Studio');
    assert.equal(f.calls.length, 0);
});

test('R20b: the app refusing (protected, bad_params) is not_allowed with its reason; other failures are failed; no runScript: scripts refused', async () => {
    const list = [{ id: 'aaaaaaaaaaaa', name: 'Clip editor', path: EXE, args: [] }, { id: 'bbbbbbbbbbbb', name: 'Scene', path: BAT, args: ['50%'] }];
    const err = (code, message) => Object.assign(new Error(message), { code });
    const refusing = createProgramRunner({ getList: () => list, exists: () => true,
        launch: async () => { throw err('failed', 'Windows could not start it (error 2)'); },
        runScript: async () => { throw err('protected', 'A batch file argument must not hold %'); } });
    await assert.rejects(() => refusing.run({ program: 'Scene' }), (e) => e.code === 'not_allowed' && e.message === 'A batch file argument must not hold %');
    await assert.rejects(() => refusing.run({ program: 'Clip editor' }), (e) => e.code === 'failed' && e.message === 'Windows could not start it (error 2)');
    for (const code of ['bad_params', 'protected']) {
        const r = createProgramRunner({ getList: () => list, exists: () => true, launch: async () => { throw err(code, 'no'); }, runScript: async () => ({ pid: 1 }) });
        await assert.rejects(() => r.run({ program: 'Clip editor' }), (e) => e.code === 'not_allowed', code);
    }
    const noScripts = createProgramRunner({ getList: () => list, exists: () => true, launch: async () => ({ pid: 5 }) });
    await assert.rejects(() => noScripts.run({ program: 'Scene' }), (e) => e.code === 'not_allowed');
    assert.deepEqual(await noScripts.run({ program: 'Clip editor' }), { program: 'Clip editor', pid: 5 });
    const noPid = createProgramRunner({ getList: () => list, exists: () => true, launch: async () => ({}) });
    assert.deepEqual(await noPid.run({ program: 'Clip editor' }), { program: 'Clip editor', pid: null });
});

test('fix round 1: in the app, saving refuses what the app\'s bridge would refuse at run time; Electron saves it as before', () => {
    const exists = () => true;
    const env = { ComSpec: 'C:\\Windows\\system32\\cmd.exe' };
    const app = (p, args = '') => validateProgram({ name: 'x', path: p, args }, { exists, app: true, env });
    const electron = (p, args = '') => validateProgram({ name: 'x', path: p, args }, { exists, env });
    for (const shell of ['C:\\Windows\\System32\\cmd.exe', 'C:\\WINDOWS\\system32\\CMD.EXE', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe']) {
        assert.match(app(shell).error, /command shells/, shell);
        assert.equal(electron(shell).ok, true, `${shell}: Electron unchanged`);
    }
    assert.match(validateProgram({ name: 'x', path: 'C:\\Tools\\tcc.exe' }, { exists, app: true, env: { ComSpec: 'c:\\tools\\TCC.EXE' } }).error, /command shells/, '%ComSpec%');
    for (const arg of ['50%', '%PATH%', 'say "hi"']) {
        assert.match(app('C:\\Tools\\scene.bat', [arg]).error, /must not hold % or quotes/, arg);
        assert.equal(electron('C:\\Tools\\scene.bat', [arg]).ok, true);
    }
    assert.match(app('C:\\100%\\scene.cmd').error, /path must not hold/);
    assert.match(app('\\\\nas\\tools\\scene.bat').error, /from a drive/, 'cmd cannot run in a network folder');
    assert.match(app('C:\\x\\notes.txt:s.bat').error, /from a drive/, 'an alternate data stream');
    assert.equal(app('C:\\Tools\\scene.bat', ['live', 'a b', 'x&y']).ok, true, 'cmd metacharacters are quoted, not refused');
    // R29: a program on a network share runs, as in Electron
    assert.equal(app('\\\\nas\\tools\\app.exe').ok, true);
    assert.match(app('\\\\?\\C:\\app.exe').error, /drive or a network folder/);
    assert.match(app('\\app.exe').error, /drive or a network folder/);
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    assert.match(main, /const v = validateProgram\(program \|\| \{\}, \{ app: isApp\(\) \}\);/);
});
