/*
 * The voice opt-out state (core/voice-optouts.js) and how the translation paths use it: until the list has
 * loaded in a process, every member counts as opted out for translation and speech.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOptOutState } from '../core/voice-optouts.js';
import { isAuthorOptedOut } from '../core/translate/author-optout.js';
import { speakTranslation } from '../core/translate/voice-speak.js';

test('has() is the plain answer; strict() fails closed until the list loaded', () => {
    const s = createOptOutState();
    assert.equal(s.loaded, false);
    assert.equal(s.has('u1'), false);
    assert.equal(s.strict('u1'), true, 'never loaded: everyone counts as opted out');
    s.load(['u2', 77]);
    assert.equal(s.loaded, true);
    assert.equal(s.strict('u1'), false);
    assert.equal(s.strict('u2'), true);
    assert.equal(s.strict(77), true, 'ids compare as strings');
    s.add('u1');
    assert.equal(s.strict('u1'), true);
    s.remove('u1');
    assert.equal(s.has('u1'), false);
});

test('add/remove before the first load do not mark it loaded', () => {
    const s = createOptOutState();
    s.add('u1');
    assert.equal(s.loaded, false);
    assert.equal(s.strict('other'), true);
});

test('author-optout: a strict check that says "not loaded" protects the author', async () => {
    const state = createOptOutState();
    const deps = { prefsOf: async () => ({ opted_out: false }), isVoiceOptedOut: async (id) => state.strict(id) };
    assert.equal(await isAuthorOptedOut('u1', deps), true, 'list never loaded');
    state.load([]);
    assert.equal(await isAuthorOptedOut('u1', deps), false);
    state.add('u1');
    assert.equal(await isAuthorOptedOut('u1', deps), true);
});

test('author-optout: still fails closed when a lookup throws', async () => {
    assert.equal(await isAuthorOptedOut('u1', { prefsOf: async () => ({}), isVoiceOptedOut: () => { throw new Error('x'); } }), true);
    assert.equal(await isAuthorOptedOut('u1', { prefsOf: async () => { throw new Error('x'); }, isVoiceOptedOut: async () => false }), true);
});

test('voice-speak: a strict opt-out check that says "not loaded" speaks nothing', async () => {
    const state = createOptOutState();
    const calls = [];
    const deps = { isMusicBusy: () => false, pending: () => 0, isOptedOut: (id) => state.strict(id), speak: async (a) => { calls.push(a); return true; } };
    const args = { guild: { id: 'g', client: {} }, channel: { id: 'v' }, text: 'Hallo', lang: 'de', detected: 'en', authorId: 'u1', deps };
    assert.equal(await speakTranslation(args), false);
    state.load([]);
    assert.equal(await speakTranslation(args), true);
    assert.equal(calls.length, 1);
});
