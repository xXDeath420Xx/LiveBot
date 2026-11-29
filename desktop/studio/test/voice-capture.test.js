'use strict';
/* 0.2.27: the hidden audio window's microphone capture (src/renderer/audio.js). It runs in Chromium only, so these read
   the source: no browser processing that moves the Windows input level, and a lost microphone is reopened by itself. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'audio.js'), 'utf8');

test('capture: no browser noise suppression, automatic gain or echo cancellation', () => {
    const m = src.match(/const constraints = \{([^}]*)\}/);
    assert.ok(m, 'constraints found');
    assert.match(m[1], /echoCancellation:\s*false/);
    assert.match(m[1], /noiseSuppression:\s*false/);
    assert.match(m[1], /autoGainControl:\s*false/);
});

test('capture: a microphone that ends or stops sending frames is reopened, quietly after the first notice', () => {
    assert.match(src, /addEventListener\('ended', \(\) => micLost\(m\)\)/);
    assert.match(src, /lastFrameAt && Date\.now\(\) - m\.lastFrameAt > SILENT_MS/);
    assert.match(src, /if \(!lost\) bridge\.voiceState\('error', 'DeviceLost'\)/);
    assert.match(src, /addEventListener\('devicechange'/);
    assert.match(src, /bridge\.onVoiceStop\(async \(\) => \{ want = null;/, 'stopping cancels the reopening');
});

test('main: a lost microphone has its own message', () => {
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    assert.match(main, /DeviceLost: 'The microphone went away/);
    assert.match(main, /microphone reopened/);
});
