'use strict';
/* Cleanup wave B6/B7: the two small helpers main.js uses (the isPrivate cache and "live"), tested on behaviour. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPrivateCheck } = require('../src/main/private-cache');
const { isLiveFrom } = require('../src/main/live-state');
const { prepareWords, containsPrivate } = require('../src/main/privacy-guard');

test('B6: the private check uses the current words, and rebuilds the prepared list only when they change', () => {
    let words = ['john smith'];
    let prepares = 0;
    const check = createPrivateCheck({
        getWords: () => words,
        prepareWords: (l) => { prepares += 1; return prepareWords(l); },
        containsPrivate,
    });
    assert.equal(check('hello John Smith there'), true);
    assert.equal(check('nothing here'), false);
    assert.equal(prepares, 1, 'prepared once for the same words');
    words = ['john smith', 'acme'];
    assert.equal(check('the Acme thing'), true, 'a new word applies to the very next transcript');
    assert.equal(prepares, 2);
    words = [];
    assert.equal(check('hello John Smith there'), false, 'a removed word stops applying');
    assert.equal(prepares, 3);
    words = undefined;
    assert.equal(check('John Smith'), false, 'no list is an empty list');
});

test('B6: the check reads the words on every call (an edit is never missed)', () => {
    let reads = 0;
    const check = createPrivateCheck({ getWords: () => { reads += 1; return ['x y']; }, prepareWords, containsPrivate });
    check('a'); check('b'); check('c');
    assert.equal(reads, 3);
});

test('B7: live is OBS connected AND streaming; recording alone, disconnected, no snapshot or a throwing OBS are not live', () => {
    assert.equal(isLiveFrom(() => ({ connected: true, streaming: true })), true);
    assert.equal(isLiveFrom(() => ({ connected: true, streaming: false, recording: true })), false);
    assert.equal(isLiveFrom(() => ({ connected: false, streaming: true })), false);
    assert.equal(isLiveFrom(() => null), false);
    assert.equal(isLiveFrom(() => undefined), false);
    assert.equal(isLiveFrom(() => { throw new Error('obs gone'); }), false);
    assert.equal(isLiveFrom(undefined), false);
});
