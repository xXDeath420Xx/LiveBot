import test from 'node:test';
import assert from 'node:assert/strict';
import { handleMyLanguage, handleOptOut, handleOptIn } from '../commands/tools/tools-translate-prefs-handler.js';

function fake(lang) {
    const replies = [];
    return {
        replies,
        user: { id: 'u1' },
        options: { getString: () => lang },
        reply: async (p) => { replies.push(p); },
    };
}
const NO_MENTIONS = { parse: [] };

test('my-language de stores de and replies in German', async () => {
    const calls = [];
    const i = fake('de');
    await handleMyLanguage(i, { setUserLanguage: async (...a) => calls.push(a) });
    assert.deepEqual(calls, [['u1', 'de']]);
    assert.equal(i.replies[0].content, 'Translations for you will be in German.');
    assert.equal(i.replies[0].ephemeral, true);
    assert.deepEqual(i.replies[0].allowedMentions, NO_MENTIONS);
});

test('my-language es / en use the language name', async () => {
    for (const [c, n] of [['es', 'Spanish'], ['en', 'English']]) {
        const i = fake(c);
        await handleMyLanguage(i, { setUserLanguage: async () => {} });
        assert.equal(i.replies[0].content, `Translations for you will be in ${n}.`);
    }
});

test('my-language auto stores null', async () => {
    const calls = [];
    const i = fake('auto');
    await handleMyLanguage(i, { setUserLanguage: async (...a) => calls.push(a) });
    assert.deepEqual(calls, [['u1', null]]);
    assert.equal(i.replies[0].content, 'Translations for you will use your Discord language.');
    assert.equal(i.replies[0].ephemeral, true);
});

test('my-language rejects an unknown value without saving', async () => {
    const calls = [];
    const i = fake('klingon');
    await handleMyLanguage(i, { setUserLanguage: async (...a) => calls.push(a) });
    assert.equal(calls.length, 0);
    assert.equal(i.replies[0].ephemeral, true);
});

test('opt-out stores true', async () => {
    const calls = [];
    const i = fake();
    await handleOptOut(i, { setUserOptOut: async (...a) => calls.push(a) });
    assert.deepEqual(calls, [['u1', true]]);
    assert.equal(i.replies[0].content, "Your messages won't be translated any more, and translations of your speech won't be read aloud. The chat reader goes on: `/voice privacy opt-out` stops that.");
    assert.equal(i.replies[0].ephemeral, true);
    assert.deepEqual(i.replies[0].allowedMentions, NO_MENTIONS);
});

test('opt-in stores false', async () => {
    const calls = [];
    const i = fake();
    await handleOptIn(i, { setUserOptOut: async (...a) => calls.push(a) });
    assert.deepEqual(calls, [['u1', false]]);
    assert.equal(i.replies[0].content, 'Your messages can be translated again.');
    assert.equal(i.replies[0].ephemeral, true);
});

test('a throwing setter gets a friendly ephemeral reply', async () => {
    const boom = async () => { throw new Error('db down'); };
    const msg = "Couldn't save that right now — try again in a minute.";
    for (const run of [
        i => handleMyLanguage(i, { setUserLanguage: boom }),
        i => handleOptOut(i, { setUserOptOut: boom }),
        i => handleOptIn(i, { setUserOptOut: boom }),
    ]) {
        const i = fake('de');
        await run(i);
        assert.equal(i.replies.length, 1);
        assert.equal(i.replies[0].content, msg);
        assert.equal(i.replies[0].ephemeral, true);
        assert.deepEqual(i.replies[0].allowedMentions, NO_MENTIONS);
    }
});

test("the three member paths reply privately when typed as text", async () => {
    const { PRIVATE_TEXT_PATHS, isPrivateTextPath } = await import("../core/command-registration.js");
    for (const p of ["tools translate my-language", "tools translate opt-out", "tools translate opt-in"]) {
        assert.ok(PRIVATE_TEXT_PATHS.has(p), p);
        assert.ok(isPrivateTextPath(p), p);
    }
});

// ---- fix wave: a setter that reports failure by returning false (the store never throws) ----

test('a setter that returns false is a failed save, not a success', async () => {
    const no = async () => false;
    const msg = "Couldn't save that right now — try again in a minute.";
    for (const run of [
        i => handleMyLanguage(i, { setUserLanguage: no }),
        i => handleOptOut(i, { setUserOptOut: no }),
        i => handleOptIn(i, { setUserOptOut: no }),
    ]) {
        const i = fake('de');
        await run(i);
        assert.equal(i.replies.length, 1);
        assert.equal(i.replies[0].content, msg);
        assert.equal(i.replies[0].ephemeral, true);
    }
});

test('a setter that returns true (or nothing) is a success', async () => {
    for (const result of [true, undefined]) {
        const i = fake();
        await handleOptOut(i, { setUserOptOut: async () => result });
        assert.match(i.replies[0].content, /won't be translated/);
    }
});
