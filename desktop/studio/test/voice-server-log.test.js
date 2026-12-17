'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SERVER_OUTCOME, voiceSummary } = require('../src/main/voice-server-log');

test('private and local-only outcomes never reach the server; noise carries no words without both switches', () => {
    assert.equal(SERVER_OUTCOME.private, undefined);
    assert.equal(SERVER_OUTCOME.short, undefined);
    assert.equal(SERVER_OUTCOME.wake, undefined);
    assert.equal(SERVER_OUTCOME.nowake, 'noise');
    const s = voiceSummary({ t: 1, outcome: 'noise', heard: 'x', closest: 'Pokeycheck' }, { logAllSpeech: false, shareSpeechText: false });
    assert.equal(s.heard, null);
});

test('the words go to the server only with both log all speech and show the words on the dashboard', () => {
    const e = { id: 'a', t: 5, outcome: 'fired', heard: 'poke check', phrase: 'Pokeycheck', confidence: 0.9, threshold: 0.8, automationId: 'x', via: 'alias', alias: 'poke check' };
    assert.equal(voiceSummary(e, { logAllSpeech: true, shareSpeechText: true }).heard, 'poke check');
    assert.equal(voiceSummary(e, { logAllSpeech: true, shareSpeechText: false }).heard, null);
    assert.equal(voiceSummary(e, { logAllSpeech: false, shareSpeechText: true }).heard, null);
    const n = voiceSummary({ t: 1, outcome: 'nowake', phrase: 'P' }, { logAllSpeech: false });
    assert.equal(n.outcome, 'noise');
    assert.equal(n.phrase, null);
});

// 0.2.31: PC voice commands. What a PC command was (a window title, a file name, the transcript) never leaves this PC: the server
// gets a plain "noise" line with no words at all, whatever the speech-log switches say.
test('PC outcomes go to the server as noise with every word field empty', () => {
    for (const o of ['pc-done', 'pc-refused', 'pc-confirm', 'pc-cancelled']) assert.equal(SERVER_OUTCOME[o], 'noise', o);
    const e = { id: 'p1', t: 9, outcome: 'pc-done', heard: 'Computer, minimise Chrome', phrase: 'minimise Chrome', confidence: 0.93, threshold: 0.8,
        closest: 'Minimise', closestAutomationId: 7, via: 'alias', alias: 'minimise chrome', action: 'window.minimise', safety: 'safe', result: 'ok',
        error: 'C:\\Users\\me\\Videos\\secret plan.mp4 is in use', automationId: null };
    for (const v of [{ logAllSpeech: false, shareSpeechText: false }, { logAllSpeech: true, shareSpeechText: false }, { logAllSpeech: true, shareSpeechText: true }]) {
        const s = voiceSummary(e, v);
        assert.equal(s.outcome, 'noise');
        for (const k of ['heard', 'phrase', 'closest', 'closestAutomationId', 'via', 'alias']) assert.equal(s[k], null, `${k} with ${JSON.stringify(v)}`);
        assert.equal(s.confidence, 0);
        assert.equal(s.threshold, null);
        assert.equal(s.automationId, null);
        const text = JSON.stringify(s);
        for (const leak of ['Chrome', 'chrome', 'secret', 'Videos', 'window.minimise', 'in use']) assert.ok(!text.includes(leak), `${leak} must not reach the server`);
    }
    const r = voiceSummary({ t: 2, outcome: 'pc-refused', heard: 'computer move report.pdf to Desktop', result: 'busy', error: 'report.pdf is in use' }, { logAllSpeech: true, shareSpeechText: true });
    assert.deepEqual(Object.keys(r).sort(), ['alias', 'automationId', 'closest', 'closestAutomationId', 'confidence', 'heard', 'id', 'outcome', 'phrase', 't', 'threshold', 'via']);
    assert.ok(!JSON.stringify(r).includes('report'));
});

test('the lead word alone, a held start and private speech stay on this PC', () => {
    for (const o of ['pc-lead', 'pc-held', 'private']) assert.equal(SERVER_OUTCOME[o], undefined, o);
});

test('ordinary noise still carries its words with both switches on (only PC lines are emptied)', () => {
    const s = voiceSummary({ t: 1, outcome: 'noise', heard: 'nice shot', closest: 'Pokeycheck' }, { logAllSpeech: true, shareSpeechText: true });
    assert.equal(s.heard, 'nice shot');
    assert.equal(s.closest, 'Pokeycheck');
});

test("final fix 5: a browser line's step and opened address never reach the server", () => {
    const e = { id: 'w1', t: 3, outcome: 'pc-done', heard: 'computer go to orsokuma dot com', action: 'web.go', safety: 'safe', result: 'ok',
        step: 0, url: 'https://orsokuma.com' };
    for (const v of [{ logAllSpeech: false, shareSpeechText: false }, { logAllSpeech: true, shareSpeechText: true }]) {
        const s = voiceSummary(e, v);
        assert.equal(s.outcome, 'noise');
        assert.equal(s.step, undefined);
        assert.equal(s.url, undefined);
        const text = JSON.stringify(s);
        for (const leak of ['orsokuma', 'https', 'web.go']) assert.ok(!text.includes(leak), `${leak} must not reach the server`);
    }
    const r = voiceSummary({ ...e, outcome: 'pc-refused', result: 'not_allowed', error: 'Only your nicknames and known sites open while live' }, { logAllSpeech: true, shareSpeechText: true });
    assert.ok(!JSON.stringify(r).includes('nicknames'), 'the refusal text stays local');
});

