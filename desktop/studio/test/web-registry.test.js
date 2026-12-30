'use strict';
/* Voice browser: the App Paths reader (web-registry.js), with a fake execFile. No registry is read. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRegistryReader, parseDefault } = require('../src/main/web-registry');

const ENV = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local' };
const out = (type, value) => `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\firefox.exe\r\n    (Default)    ${type}    ${value}\r\n    Path    REG_SZ    C:\\x\r\n\r\n`;

function fake(answers) {
    const calls = [];
    const execFile = (file, args, opts, cb) => {
        calls.push([file, args, opts]);
        const key = args[1];   // the registry key
        const a = answers(key);
        if (a instanceof Error) cb(a, '', 'ERROR'); else cb(null, a, '');
    };
    execFile.calls = calls;
    return execFile;
}

test('parseDefault: REG_SZ, REG_EXPAND_SZ with %VAR% from env, quotes dropped; anything odd is null', () => {
    assert.equal(parseDefault(out('REG_SZ', 'C:\\Program Files\\Mozilla Firefox\\firefox.exe'), ENV), 'C:\\Program Files\\Mozilla Firefox\\firefox.exe');
    assert.equal(parseDefault(out('REG_EXPAND_SZ', '%ProgramFiles%\\Mozilla Firefox\\firefox.exe'), ENV), 'C:\\Program Files\\Mozilla Firefox\\firefox.exe');
    assert.equal(parseDefault(out('REG_SZ', '"C:\\a b\\firefox.exe"'), ENV), 'C:\\a b\\firefox.exe');
    assert.equal(parseDefault(out('REG_EXPAND_SZ', '%NOPE%\\firefox.exe'), ENV), null, 'an unknown variable');
    assert.equal(parseDefault(out('REG_DWORD', '0x1'), ENV), null);
    assert.equal(parseDefault('ERROR: The system was unable to find the specified registry key', ENV), null);
    assert.equal(parseDefault('', ENV), null);
    assert.equal(parseDefault(null, ENV), null);
});

test('refresh runs reg.exe by full path, no shell, once per browser per hive; read answers from the cache', async () => {
    const ef = fake((key) => (key.startsWith('HKLM') && key.endsWith('\\firefox.exe') ? out('REG_SZ', 'C:\\FF\\firefox.exe') : new Error('not found')));
    const r = createRegistryReader({ execFile: ef, env: ENV });
    assert.equal(r.read('firefox.exe'), null, 'nothing before the first refresh');
    await r.refresh();
    assert.equal(r.read('firefox.exe'), 'C:\\FF\\firefox.exe');
    assert.equal(r.read('chrome.exe'), null);
    assert.equal(r.read('notepad.exe'), null, 'only the browsers Studio knows');
    const keys = ef.calls.map(([, args]) => args[1]);
    assert.equal(new Set(keys).size, keys.length, 'each key once, although two browsers are called opera.exe');
    assert.equal(keys.length, 11, 'six names, HKLM and HKCU, but not HKCU for the one HKLM already named');
    for (const [file, args, opts] of ef.calls) {
        assert.equal(file, 'C:\\Windows\\System32\\reg.exe');
        assert.equal(args[0], 'query');
        assert.match(args[1], /^HK(LM|CU)\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\(firefox|chrome|msedge|brave|vivaldi|opera)\.exe$/);
        assert.deepEqual(args.slice(2), ['/ve']);
        assert.equal(opts.shell, false);
        assert.ok(opts.timeout > 0 && opts.timeout <= 5000);
        assert.equal(opts.windowsHide, true);
    }
});

test('HKLM wins, else HKCU; errors and garbage are null; refresh never rejects', async () => {
    const ef = fake((key) => {
        if (key.endsWith('\\chrome.exe')) return key.startsWith('HKLM') ? new Error('x') : out('REG_SZ', 'C:\\U\\chrome.exe');
        if (key.endsWith('\\msedge.exe')) return 'garbage';
        throw new Error('boom');   // a throwing execFile
    });
    const r = createRegistryReader({ execFile: ef, env: ENV });
    await r.refresh();
    assert.equal(r.read('chrome.exe'), 'C:\\U\\chrome.exe');
    assert.equal(r.read('msedge.exe'), null);
    assert.equal(r.read('brave.exe'), null);
});

test('final fix 13: an empty HKLM key ("(value not set)") or any value that is not a drive path does not hide HKCU', async () => {
    const ef = fake((key) => {
        if (key.endsWith('\\firefox.exe')) return key.startsWith('HKLM') ? out('REG_SZ', '(value not set)') : out('REG_SZ', 'C:\\U\\firefox.exe');
        if (key.endsWith('\\chrome.exe')) return key.startsWith('HKLM') ? out('REG_SZ', 'chrome.exe') : out('REG_EXPAND_SZ', '"%LOCALAPPDATA%\\Chrome\\chrome.exe"');
        if (key.endsWith('\\msedge.exe')) return out('REG_SZ', '\\\\server\\share\\msedge.exe');
        return out('REG_SZ', '(value not set)');
    });
    const r = createRegistryReader({ execFile: ef, env: ENV });
    await r.refresh();
    assert.equal(r.read('firefox.exe'), 'C:\\U\\firefox.exe', 'HKCU, not "(value not set)"');
    assert.equal(r.read('chrome.exe'), 'C:\\Users\\x\\AppData\\Local\\Chrome\\chrome.exe', 'expanded, quotes dropped, then checked');
    assert.equal(r.read('msedge.exe'), null, 'a share path is not kept');
    assert.equal(r.read('brave.exe'), null);
});

test('final fix 13: parseDefault reads only the first value line, the (Default) one /ve asks for (no split on a Path line)', () => {
    const src = require('node:fs').readFileSync(require.resolve('../src/main/web-registry'), 'utf8');
    assert.doesNotMatch(src, /split\(\/\\r\?\\n\\s\*Path\\s\/\)/);
    assert.equal(parseDefault(out('REG_SZ', 'C:\\FF\\firefox.exe'), ENV), 'C:\\FF\\firefox.exe');
    assert.equal(parseDefault(out('REG_DWORD', '0x1'), ENV), null, 'a later REG_SZ line is never read instead');
});

test('no trustworthy SystemRoot: nothing is started', async () => {
    const ef = fake(() => out('REG_SZ', 'C:\\x\\firefox.exe'));
    const r = createRegistryReader({ execFile: ef, env: { SystemRoot: '..\\evil' } });
    await r.refresh();
    assert.equal(ef.calls.length, 0);
    assert.equal(r.read('firefox.exe'), null);
});
