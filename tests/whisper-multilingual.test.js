import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcribePcm, transcribePcmDetailed } from '../utils/whisper-stt.js';

const pcm = Buffer.alloc(32000); // 1 s of silence, 16 kHz mono s16le

function fakeFetch(body, calls = []) {
    const impl = async (url, init) => {
        const fields = {};
        for (const [k, v] of init.body.entries()) fields[k] = typeof v === 'string' ? v : '(file)';
        calls.push({ url, fields });
        return { ok: true, status: 200, json: async () => body };
    };
    return impl;
}

test('multilingual posts response_format=json and language=auto, returns language null', async () => {
    const calls = [];
    const r = await transcribePcmDetailed(pcm, 'multilingual', { fetchImpl: fakeFetch({ text: 'Hallo Welt, wie gehts', language: 'german' }, calls) });
    assert.equal(calls.length, 1);
    assert.match(calls[0].url, /:8180\/inference$/);
    assert.equal(calls[0].fields.language, 'auto');
    assert.equal(calls[0].fields.response_format, 'json');
    assert.deepEqual(r, { text: 'Hallo Welt, wie gehts', language: null });
});

test('uses saved language: language=es is sent and returned', async () => {
    const calls = [];
    const r = await transcribePcmDetailed(pcm, 'multilingual', { language: 'es', fetchImpl: fakeFetch({ text: 'Hola amigos' }, calls) });
    assert.equal(calls[0].fields.language, 'es');
    assert.equal(calls[0].fields.response_format, 'json');
    assert.deepEqual(r, { text: 'Hola amigos', language: 'es' });
});

test('hallucination filtered -> text empty', async () => {
    const r = await transcribePcmDetailed(pcm, 'multilingual', { fetchImpl: fakeFetch({ text: '[BLANK_AUDIO]' }) });
    assert.equal(r.text, '');
});

test('fast and accurate keep the old request: json, no language field', async () => {
    for (const model of ['fast', 'accurate']) {
        const calls = [];
        const r = await transcribePcmDetailed(pcm, model, { fetchImpl: fakeFetch({ text: 'hello there friend' }, calls) });
        assert.equal(r.text, 'hello there friend');
        assert.equal(calls[0].fields.response_format, 'json');
        assert.equal('language' in calls[0].fields, false);
        assert.match(calls[0].url, model === 'fast' ? /:8178\// : /:8179\//);
    }
});

test('transcribePcm stays a string-returning wrapper', async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = fakeFetch({ text: 'hello there friend' });
    try {
        assert.equal(await transcribePcm(pcm, 'fast'), 'hello there friend');
    } finally { globalThis.fetch = orig; }
});
