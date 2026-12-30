import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTargetLanguage, buildReply } from '../core/translate/target.js';
import { DEFAULT_LANGS as LANGS } from '../core/translate/langs.js';
import { data, execute, handleTranslateButton, translateMessage } from '../commands/context/translate-message.js';

const noMentions = { parse: [] };

test('resolveTargetLanguage: saved language wins', () => {
    assert.equal(resolveTargetLanguage({ prefs: { language: 'es' }, locale: 'de', languages: LANGS }), 'es');
});
test('resolveTargetLanguage: Discord locale when it is offered', () => {
    assert.equal(resolveTargetLanguage({ prefs: {}, locale: 'de', languages: LANGS }), 'de');
    assert.equal(resolveTargetLanguage({ prefs: {}, locale: 'de', languages: ['en', 'es'] }), 'en');
});
test('resolveTargetLanguage: unsupported locale falls back to en', () => {
    assert.equal(resolveTargetLanguage({ prefs: {}, locale: 'fr', languages: LANGS }), 'en');
});
test('resolveTargetLanguage: stored bot-reply language beats the client locale', () => {
    assert.equal(resolveTargetLanguage({ prefs: {}, storedLocale: 'de', locale: 'es', languages: LANGS }), 'de');
    assert.equal(resolveTargetLanguage({ prefs: { language: 'es' }, storedLocale: 'de', locale: 'en', languages: LANGS }), 'es');
});

test('both engines down: friendly ephemeral message', async () => {
    const r = await buildReply({ text: 'hallo welt', to: 'en', languages: LANGS, translate: async () => null });
    assert.deepEqual(r, { content: "Couldn't translate that right now — try again in a minute.", ephemeral: true });
});

test('translated reply: header, flags, text cut at 1900, user priority', async () => {
    let seen;
    const long = 'x'.repeat(3000);
    const r = await buildReply({
        text: 'hallo', to: 'en', languages: LANGS, guildId: 'g1',
        translate: async (t, o) => { seen = o; return { text: long, from: 'de', to: 'en', engine: 'libre' }; },
    });
    assert.equal(seen.priority, 'user');
    assert.equal(seen.to, 'en');
    assert.ok(r.content.startsWith('**Translated from German** 🇩🇪→🇬🇧\n'));
    assert.equal(r.content.split('\n')[1].length, 1900);
    assert.equal(r.ephemeral, true);
    assert.equal(r.components, undefined);
});

test('same language: buttons for the other server languages', async () => {
    const r = await buildReply({
        text: 'hallo', to: 'de', languages: LANGS, messageId: '555',
        translate: async () => ({ text: 'hallo', from: 'de', to: 'de', engine: 'libre' }),
    });
    const ids = r.components[0].components.map(b => b.toJSON().custom_id);
    assert.deepEqual(ids, ['translate:555:en', 'translate:555:es']);
    assert.equal(r.ephemeral, true);
});

function deps(over = {}) {
    return {
        getTranslationConfig: async () => ({ languages: LANGS }),
        getUserPrefs: async (id) => (id === 'optout' ? { language: null, opted_out: true } : { language: null, opted_out: false }),
        getStoredLocale: async () => null,
        translate: async () => ({ text: 'hello', from: 'de', to: 'en', engine: 'libre' }),
        isVoiceOptedOut: async () => false,
        logWarn: async () => {},
        ...over,
    };
}
const msg = (o = {}) => ({ id: 'm1', content: 'hallo welt', author: { id: 'a1', bot: false }, webhookId: null, ...o });

test('author who opted out is refused and never translated', async () => {
    let called = false;
    const r = await translateMessage({ message: msg({ author: { id: 'optout' } }), userId: 'u', guildId: 'g', locale: 'en-US' },
        deps({ translate: async () => { called = true; return null; } }));
    assert.equal(r.content, 'That member has asked not to be translated.');
    assert.equal(called, false);
});

test('bots and webhooks are refused', async () => {
    const r1 = await translateMessage({ message: msg({ author: { id: 'b', bot: true } }), userId: 'u', guildId: 'g' }, deps());
    const r2 = await translateMessage({ message: msg({ webhookId: 'w' }), userId: 'u', guildId: 'g' }, deps());
    assert.match(r1.content, /bot or webhook/);
    assert.match(r2.content, /bot or webhook/);
});

test('data is a Message context menu named Translate, for servers and for people\'s own accounts', () => {
    const j = data.toJSON();
    assert.equal(j.name, 'Translate');
    assert.equal(j.type, 3);
    assert.deepEqual([j.integration_types, j.contexts], [[0, 1], [0, 1, 2]]);
});

function fakeInteraction(over = {}) {
    const calls = [];
    return {
        calls,
        guild: { id: 'g' }, guildId: 'g', locale: 'en-US', user: { id: 'u' },
        deferReply: async (o) => { calls.push(['defer', o]); },
        editReply: async (o) => { calls.push(['edit', o]); },
        reply: async (o) => { calls.push(['reply', o]); },
        ...over,
    };
}

test('execute: replies ephemeral with allowedMentions none', async () => {
    const i = fakeInteraction({ targetMessage: msg() });
    await execute(i, deps());
    const edit = i.calls.find(c => c[0] === 'edit')[1];
    assert.deepEqual(edit.allowedMentions, noMentions);
    assert.match(edit.content, /Translated from German/);
    assert.equal(i.calls[0][1].ephemeral, true);
});

test('button: translates into the pressed language; gone message says so', async () => {
    let to;
    const ok = fakeInteraction({
        customId: 'translate:m1:es',
        channel: { messages: { fetch: async () => msg() } },
    });
    assert.equal(await handleTranslateButton(ok, deps({ translate: async (t, o) => { to = o.to; return { text: 'hola', from: 'de', to: 'es' }; } })), true);
    assert.equal(to, 'es');

    const gone = fakeInteraction({
        customId: 'translate:m1:es',
        channel: { messages: { fetch: async () => { throw new Error('Unknown Message'); } } },
    });
    await handleTranslateButton(gone, deps());
    const edit = gone.calls.find(c => c[0] === 'edit')[1];
    assert.equal(edit.content, 'That message is gone.');
    assert.deepEqual(edit.allowedMentions, noMentions);
});

test('button: malformed custom id is not ours', async () => {
    assert.equal(await handleTranslateButton(fakeInteraction({ customId: 'translate:m1:xx' }), deps()), false);
});

// ---- fix wave: 5-button cap and stuck "thinking..." ----
const TWELVE = ['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'ru', 'ja', 'ko', 'tr', 'sv'];

test('same language on a 12-language server: exactly one row of 5 buttons, saved order minus the current one', async () => {
    const r = await buildReply({
        text: 'hello', to: 'en', languages: TWELVE, messageId: 'm9',
        translate: async () => ({ text: 'hello', from: 'en', to: 'en' }),
    });
    assert.equal(r.components.length, 1);
    const buttons = r.components[0].toJSON().components;
    assert.equal(buttons.length, 5);
    assert.deepEqual(buttons.map(b => b.custom_id), ['de', 'es', 'fr', 'it', 'nl'].map(c => `translate:m9:${c}`));
});

test('already-in-language check folds pt and pb', async () => {
    const r = await buildReply({ text: 'ola', to: 'pb', languages: ['en', 'pb'], translate: async () => ({ text: 'ola', from: 'pt', to: 'pb' }) });
    assert.match(r.content, /already in/);
});

function rcInteraction({ failFirst = false, failAll = false } = {}) {
    const edits = [];
    return {
        edits, guild: {}, guildId: 'g1', locale: 'en-US', user: { id: 'u1' },
        targetMessage: { id: 'm1', content: 'hello', author: { id: 'a1', bot: false } },
        deferReply: async () => {},
        editReply: async (p) => { edits.push(p); if (failAll || (failFirst && edits.length === 1)) throw new Error('Invalid Form Body'); },
    };
}
const RC_DEPS = {
    getTranslationConfig: async () => ({ languages: TWELVE }),
    getUserPrefs: async () => ({}),
    getStoredLocale: async () => null,
    translate: async () => ({ text: 'hello', from: 'en', to: 'en' }),
    isVoiceOptedOut: async () => false,
    logWarn: async () => {},
};

test('a rejected editReply is retried once with the plain notice, never left thinking', async () => {
    const i = rcInteraction({ failFirst: true });
    await execute(i, RC_DEPS);
    assert.equal(i.edits.length, 2);
    assert.match(i.edits[1].content, /Couldn't translate/);
    assert.deepEqual(i.edits[1].components, []);
});

test('an editReply that always fails does not throw out of execute or the button handler', async () => {
    const i = rcInteraction({ failAll: true });
    await execute(i, RC_DEPS);
    assert.equal(i.edits.length, 2);
    const b = { ...rcInteraction({ failAll: true }), customId: 'translate:m1:de', channel: { messages: { fetch: async () => ({ id: 'm1', content: 'hi', author: { id: 'a1' } }) } } };
    assert.equal(await handleTranslateButton(b, RC_DEPS), true);
});

test('a failed retry reply is logged too, like the first failure', async () => {
    const warned = [];
    const i = rcInteraction({ failAll: true });
    await execute(i, { ...RC_DEPS, logWarn: async (m) => { warned.push(m); } });
    assert.equal(warned.length, 2);
    assert.match(warned[0], /right-click reply failed: Invalid Form Body/);
    assert.match(warned[1], /right-click retry reply failed: Invalid Form Body/);
    assert.ok(!warned.some((m) => m.includes('hello')), 'no message text in the log');
});
