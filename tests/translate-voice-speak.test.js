import { test } from 'node:test';
import assert from 'node:assert/strict';
import { speakTranslation, MAX_PENDING } from '../core/translate/voice-speak.js';

const guild = { id: 'g1', client: { tag: 'c' } };
const channel = { id: 'v1' };

function deps(over = {}) {
    const calls = [];
    return {
        calls,
        isMusicBusy: () => false,
        pending: () => 0,
        isOptedOut: () => false,
        speak: async args => { calls.push(args); return true; },
        ...over,
    };
}

test('skips phrase already in speak language', async () => {
    const d = deps();
    const ok = await speakTranslation({ guild, channel, text: 'Hello', lang: 'en', detected: 'en', deps: d });
    assert.equal(ok, false);
    assert.equal(d.calls.length, 0);
});

test('uses thorsten for de / davefx for es / ryan for en', async () => {
    const d = deps();
    assert.equal(await speakTranslation({ guild, channel, text: 'Hallo', lang: 'de', detected: 'en', deps: d }), true);
    assert.equal(await speakTranslation({ guild, channel, text: 'Hola', lang: 'es', detected: 'en', deps: d }), true);
    assert.equal(await speakTranslation({ guild, channel, text: 'Hello', lang: 'en', detected: 'de', deps: d }), true);
    assert.deepEqual(d.calls.map(c => c.voice), ['thorsten', 'davefx', 'ryan']);
    assert.equal(d.calls[0].text, 'Hallo');
    assert.equal(d.calls[0].channel, channel);
});

test('quiet while music plays', async () => {
    const d = deps({ isMusicBusy: () => true });
    assert.equal(await speakTranslation({ guild, channel, text: 'Hello', lang: 'en', detected: 'de', deps: d }), false);
    assert.equal(d.calls.length, 0);
});

test('queue cap 5', async () => {
    let pending = MAX_PENDING - 1;
    const d = deps({ pending: () => pending });
    assert.equal(MAX_PENDING, 5);
    assert.equal(await speakTranslation({ guild, channel, text: 'Hello', lang: 'en', detected: 'de', deps: d }), true);
    pending = 5;
    assert.equal(await speakTranslation({ guild, channel, text: 'Hello', lang: 'en', detected: 'de', deps: d }), false);
    assert.equal(d.calls.length, 1);
});

test('skips an opted-out author', async () => {
    const d = deps({ isOptedOut: id => id === 'u1' });
    assert.equal(await speakTranslation({ guild, channel, text: 'Hello', lang: 'en', detected: 'de', authorId: 'u1', deps: d }), false);
    assert.equal(await speakTranslation({ guild, channel, text: 'Hello', lang: 'en', detected: 'de', authorId: 'u2', deps: d }), true);
});

test('empty text or unknown language is not spoken', async () => {
    const d = deps();
    assert.equal(await speakTranslation({ guild, channel, text: '  ', lang: 'en', deps: d }), false);
    assert.equal(await speakTranslation({ guild, channel, text: 'x', lang: 'xx', deps: d }), false);
    assert.equal(await speakTranslation({ guild, channel, text: 'x', lang: 'ja', deps: d }), false);
});

test('a false from the reader (could not join / yielded) is false', async () => {
    const d = deps({ speak: async () => false });
    assert.equal(await speakTranslation({ guild, channel, text: 'Hello', lang: 'en', detected: 'de', deps: d }), false);
});
