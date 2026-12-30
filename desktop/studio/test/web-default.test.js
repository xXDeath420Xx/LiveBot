'use strict';
/* Voice browser: the default browser of Windows (web-default.js), with a fake shlwapi; one test asks Windows itself (read only). */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createDefaultBrowser, askWindows } = require('../src/main/web-default');

/** A module of its own per test, so the bound function of one test never answers in another. */
function fresh() {
    const file = require.resolve('../src/main/web-default');
    delete require.cache[file];
    return require(file);
}

function fakeKoffi(answer) {
    const calls = [];
    return { calls, load: (dll) => ({ func: (decl) => (flags, str, assoc, extra, out, size) => {
        calls.push({ dll, decl, flags, str, assoc, extra, room: size[0], bytes: out.length });
        const a = answer();
        if (typeof a === 'number') return a;
        out.write(`${a}\0`, 0, 'utf16le');
        return 0;
    } }) };
}

test('askWindows asks for the program of the protocol https, by the person\'s own choice', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
    const k = fakeKoffi(() => 'C:\\Program Files\\Mozilla Firefox\\firefox.exe');
    assert.equal(fresh().askWindows(k), 'C:\\Program Files\\Mozilla Firefox\\firefox.exe');
    const [c] = k.calls;
    assert.equal(c.dll, 'shlwapi.dll');
    assert.deepEqual([c.flags, c.str, c.assoc, c.extra], [0x1000 | 0x20, 2, 'https', 'open'], 'ASSOCF_IS_PROTOCOL | ASSOCF_NOTRUNCATE, ASSOCSTR_EXECUTABLE');
    assert.equal(c.room * 2, c.bytes, 'the room is given in characters');
    assert.equal(fresh().askWindows(fakeKoffi(() => -2147467261)), null, 'an error code: none');
    assert.equal(fresh().askWindows(fakeKoffi(() => '')), null);
});

test('createDefaultBrowser: asked at every call, trimmed, null for nothing; a failure is logged once and never thrown', () => {
    let answer = ' C:\\a\\chrome.exe ';
    const warns = [];
    const d = createDefaultBrowser({ query: () => { if (answer instanceof Error) throw answer; return answer; }, logger: { warn: (m, x) => warns.push([m, x]) } });
    assert.equal(d(), 'C:\\a\\chrome.exe');
    for (const none of [null, undefined, '', '  ', 7]) { answer = none; assert.equal(d(), null, String(none)); }
    answer = new Error('no dll');
    assert.deepEqual([d(), d()], [null, null]);
    assert.equal(warns.length, 1);
    answer = 'C:\\b\\msedge.exe';
    assert.equal(d(), 'C:\\b\\msedge.exe');
});

test('Windows itself: a full path to a program, or null', { skip: process.platform !== 'win32' && 'Windows only' }, () => {
    const p = askWindows();
    if (p !== null) { assert.ok(path.win32.isAbsolute(p)); assert.match(p, /\.exe$/i); }
});
