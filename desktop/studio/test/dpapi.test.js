'use strict';
/*
 * Task 2.2: studio-engine's safeStorage (src/engine/dpapi.js): Windows DPAPI (CryptProtectData / CryptUnprotectData,
 * CurrentUser) through koffi, with Electron safeStorage's shape. Windows only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSafeStorage } = require('../src/engine/dpapi');

const win = process.platform === 'win32';

test('encrypt then decrypt gives the text back', { skip: !win && 'Windows only' }, () => {
    const s = createSafeStorage();
    assert.equal(s.isEncryptionAvailable(), true);
    assert.equal(s.decryptString(s.encryptString('x')), 'x');
    const text = 'obs-pässwörd ✓ with spaces';
    const sealed = s.encryptString(text);
    assert.ok(Buffer.isBuffer(sealed));
    assert.ok(!sealed.toString('latin1').includes('obs-p'), 'the sealed bytes do not carry the text');
    assert.equal(s.decryptString(sealed), text);
    assert.equal(s.decryptString(s.encryptString('')), '');
});

test('decrypting bytes that were never sealed throws (config.js treats that as not saved)', { skip: !win && 'Windows only' }, () => {
    const s = createSafeStorage();
    assert.throws(() => s.decryptString(Buffer.from('v10 not a dpapi blob')));
    assert.throws(() => s.decryptString('not a buffer'));
});

test('off Windows encryption is reported unavailable and encrypt throws', { skip: win && 'not Windows only' }, () => {
    const s = createSafeStorage();
    assert.equal(s.isEncryptionAvailable(), false);
    assert.throws(() => s.encryptString('x'));
});

test('encryptBytes / decryptBytes round-trip raw bytes (Task 2.4: the 32-byte key in Electron\'s Local State)', { skip: !win && 'Windows only' }, () => {
    const s = createSafeStorage();
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 200) & 0xff));   // not valid UTF-8 text
    const sealed = s.encryptBytes(key);
    assert.ok(!sealed.includes(key));
    assert.deepEqual(s.decryptBytes(sealed), key);
    assert.throws(() => s.encryptBytes('text'), TypeError);
    assert.throws(() => s.decryptBytes(Buffer.from('not a blob')));
});
