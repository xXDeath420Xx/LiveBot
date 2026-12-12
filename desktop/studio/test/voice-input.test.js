'use strict';
/*
 * Which microphone voice commands use when none is saved and Windows names no communications microphone
 * (src/main/voice-input.js, used by main.js resolveVoiceInput). Electron: a device whose label says "mic", else the first
 * that is not a bus. The CertiFried Studio app (R25, fix round 1): only a source of the bridge's mic.sources in group
 * 'mic' (OBS's Mic/Aux channel, other audio input captures) that is not a bus; never desktop audio or a media source,
 * whatever its name. appDefaultMic: what the bridge listens to for 'communications' (the first 'mic' source).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fallbackMic, appDefaultMic } = require('../src/main/voice-input');

const BUS = /voicemeeter|vb-audio|stereo mix|\bcable\b/i;
const isBus = (d) => !!d && BUS.test(d.label);
const dev = (label, group) => ({ id: label, groupId: '', label, ...(group ? { group } : {}) });

test('Electron: a label with "mic" first, else the first device that is not a bus; none: null', () => {
    assert.equal(fallbackMic([dev('Line In (Realtek)'), dev('Microphone (USB)')], { isBus }).label, 'Microphone (USB)');
    assert.equal(fallbackMic([dev('VoiceMeeter Output'), dev('Headset Mic (VoiceMeeter)'), dev('Line In')], { isBus }).label, 'Line In');
    assert.equal(fallbackMic([dev('CABLE Output')], { isBus }), null);
    assert.equal(fallbackMic([], { isBus }), null);
});

test('the app: the first mic.sources source in group mic that is not a bus, whatever its name says', () => {
    const sources = [dev('Mikrofon/AUX', 'mic'), dev('Mic check sfx', 'other'), dev('Desktop-Audio', 'desktop')];
    assert.equal(fallbackMic(sources, { isBus, app: true }).label, 'Mikrofon/AUX');
    assert.equal(fallbackMic(sources, { isBus, app: false }).label, 'Mic check sfx', 'Electron would have picked the media source');
    assert.equal(fallbackMic([dev('VoiceMeeter Out B1', 'mic'), dev('Headset', 'mic'), dev('Desktop Audio', 'desktop')], { isBus, app: true }).label, 'Headset');
    assert.equal(fallbackMic([], { isBus, app: true }), null);
    // entries without a group (a bridge before fix round 1) are never picked
    assert.equal(fallbackMic([dev('Mic/Aux')], { isBus, app: true }), null);
});

test('the app, Mic/Aux is a Voicemeeter bus, plus Desktop Audio and a media source called "Mic check sfx": no pick, the bus is warned about', () => {
    const sources = [dev('VoiceMeeter Out B1', 'mic'), dev('Mic check sfx', 'other'), dev('Desktop Audio', 'desktop')];
    // no microphone to pick: never Desktop Audio, never the media source
    assert.equal(fallbackMic(sources, { isBus, app: true }), null);
    // main.js then uses 'communications', which the bridge reads as Mic/Aux; that is shown by its name, a bus: warned
    const shown = appDefaultMic(sources);
    assert.equal(shown.label, 'VoiceMeeter Out B1');
    assert.equal(isBus(shown), true);
    assert.equal(appDefaultMic([dev('Mic check sfx', 'other'), dev('Desktop Audio', 'desktop')]), null, 'no Mic/Aux at all: nothing shown as the mic');
    // main.js wiring: the suggestion is `mic` (fallbackMic: never desktop audio); the label comes from appDefaultMic
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
    const fn = main.slice(main.indexOf('async function resolveVoiceInput'), main.indexOf('function startPtt'));
    assert.match(fn, /const appDefault = isApp\(\) && id === 'communications' \? appDefaultMic\(real\) : null;/);
    assert.match(fn, /suggestion: bus && mic && mic\.id !== id \?/);
    assert.match(fn, /const mic = commReal && !isBus\(commReal\) \? commReal : fallbackMic\(real, \{ isBus, app: isApp\(\) \}\);/);
});
