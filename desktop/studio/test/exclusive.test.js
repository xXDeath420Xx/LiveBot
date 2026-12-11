'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { claim, isHeld, ELECTRON_MUTEX, APP_MUTEX } = require('../src/main/exclusive');

const win = process.platform === 'win32' ? {} : { skip: 'Windows only' };
const EXCLUSIVE = path.join(__dirname, '..', 'src', 'main', 'exclusive.js');

test('mutex names are the agreed ones', () => {
    assert.equal(ELECTRON_MUTEX, 'Local\\CertiFriedStudio-Electron');
    assert.equal(APP_MUTEX, 'Local\\CertiFriedStudio-App');
});

test('claim: first holder wins, a second process is refused, release frees the name', win, () => {
    const name = `Local\\CF-test-${process.pid}`;
    assert.equal(isHeld(name), false);
    const mine = claim(name);
    assert.equal(mine.ok, true);
    assert.equal(isHeld(name), true);
    const child = spawnSync(process.execPath, ['-e',
        `const x=require(${JSON.stringify(EXCLUSIVE)});const c=x.claim(${JSON.stringify(name)});console.log(JSON.stringify({ok:c.ok,held:x.isHeld(${JSON.stringify(name)})}));`], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout.trim()), { ok: false, held: true });
    mine.release();
    assert.equal(isHeld(name), false);
    const again = claim(name);
    assert.equal(again.ok, true);
    again.release();
});
