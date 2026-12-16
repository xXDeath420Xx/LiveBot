import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captionContent, translationsFor, resolveLanguage, createPostQueue, MAX_CAPTION } from '../core/translate/captions.js';
import { CaptionPoster } from '../core/voice-caption-poster.js';

const tr = { en: 'Hello', es: 'Hola', de: 'Hallo' };
const fakeTranslate = async (text, { to }) => (tr[to] ? { text: tr[to], to } : null);

test('captionContent puts translations as subtext lines', () => {
    assert.equal(
        captionContent({ text: 'Hallo', translations: [{ lang: 'en', text: 'Hello' }, { lang: 'es', text: 'Hola' }] }),
        'Hallo\n-# 🇬🇧 Hello\n-# 🇪🇸 Hola');
});

test('captionContent without translations is the original only', () => {
    assert.equal(captionContent({ text: 'Hi there' }), 'Hi there');
    assert.equal(captionContent({ text: 'Hi', translations: [] }), 'Hi');
});

test('captionContent escapes text but not the subtext prefix or flag', () => {
    const out = captionContent({ text: '*x*', translations: [{ lang: 'en', text: '_y_' }] });
    assert.equal(out, '\\*x\\*\n-# 🇬🇧 \\_y\\_');
});

test('captionContent cuts at 2000 characters', () => {
    const out = captionContent({ text: 'a'.repeat(1500), translations: [{ lang: 'en', text: 'b'.repeat(1500) }] });
    assert.equal(out.length, MAX_CAPTION);
    assert.equal(MAX_CAPTION, 2000);
});

test('compact blocks carry the same sub-lines under each name line', () => {
    const p = new CaptionPoster({ channel: { id: '1' }, client: {}, style: 'compact' });
    const blocks = p.compactBlocks([
        { name: 'Ann', text: 'Hallo', translations: [{ lang: 'en', text: 'Hello' }] },
        { name: 'Bob', text: 'Hi' },
    ]);
    assert.deepEqual(blocks, ['**Ann:** Hallo\n-# 🇬🇧 Hello\n**Bob:** Hi']);
});

test('translationsFor translates into every other server language in order', async () => {
    const calls = [];
    const t = async (text, o) => { calls.push(o); return fakeTranslate(text, o); };
    const out = await translationsFor('Hallo', 'de', ['en', 'de', 'es'], t);
    assert.deepEqual(out, [{ lang: 'en', text: 'Hello' }, { lang: 'es', text: 'Hola' }]);
    assert.deepEqual(calls.map(c => c.to), ['en', 'es']);
    assert.ok(calls.every(c => c.from === 'de'));
});

test('translationsFor skips null translations and survives a throwing translate', async () => {
    const t = async (text, { to }) => { if (to === 'en') throw new Error('boom'); return null; };
    assert.deepEqual(await translationsFor('Hallo', 'de', ['en', 'de', 'es'], t), []);
    const t2 = async (text, { to }) => (to === 'es' ? { text: 'Hola' } : null);
    assert.deepEqual(await translationsFor('Hallo', 'de', ['en', 'de', 'es'], t2), [{ lang: 'es', text: 'Hola' }]);
});

test('translationsFor with no detected language returns nothing', async () => {
    assert.deepEqual(await translationsFor('x', null, ['en', 'de'], fakeTranslate), []);
});

test('resolveLanguage uses the whisper language when present, no detect call', async () => {
    let called = false;
    const lang = await resolveLanguage('Hola', 'es', ['en', 'de', 'es'], async () => { called = true; return null; });
    assert.equal(lang, 'es');
    assert.equal(called, false);
});

test('resolveLanguage detects when whisper gave null; low confidence or foreign language gives null', async () => {
    const langs = ['en', 'de', 'es'];
    assert.equal(await resolveLanguage('Hallo', null, langs, async () => ({ lang: 'de', confidence: 0.9 })), 'de');
    assert.equal(await resolveLanguage('Hallo', null, langs, async () => ({ lang: 'de', confidence: 0.4 })), null);
    assert.equal(await resolveLanguage('Bonjour', null, langs, async () => ({ lang: 'fr', confidence: 0.99 })), null);
    assert.equal(await resolveLanguage('x', null, langs, async () => null), null);
    assert.equal(await resolveLanguage('x', null, langs, async () => { throw new Error('down'); }), null);
    assert.equal(await resolveLanguage('Bonjour', 'fr', langs, async () => null), null);
});

test('post queue: a first phrase with a slow translation still posts before the second', async () => {
    const q = createPostQueue();
    const posted = [];
    const phrase = async (label, ms, { fail = false } = {}) => {
        const slot = q.claim();            // claimed synchronously, in transcription order
        try {
            await new Promise(r => setTimeout(r, ms));   // translation
            if (fail) throw new Error('boom');
            await slot.turn;
            posted.push(label);
        } finally { slot.done(); }
    };
    await Promise.allSettled([phrase('first', 40), phrase('second', 1), phrase('third', 5)]);
    assert.deepEqual(posted, ['first', 'second', 'third']);
});

test('post queue: a failed or skipped phrase never blocks the ones after it', async () => {
    const q = createPostQueue();
    const posted = [];
    const a = q.claim(), b = q.claim(), c = q.claim();
    a.done(); a.done();                                   // idempotent
    const run = async (slot, label, throws) => {
        try { if (throws) throw new Error('x'); await slot.turn; posted.push(label); } finally { slot.done(); }
    };
    await Promise.allSettled([run(b, 'b', true), run(c, 'c', false)]);
    assert.deepEqual(posted, ['c']);
});

// ---- fix wave: caption cap and detection folding ----
const many = ['en', 'de', 'es', 'fr', 'it', 'nl', 'pl', 'ru', 'ja', 'ko', 'tr', 'sv'];

test('translationsFor caps targets at 5, first ones in saved order', async () => {
    const calls = [];
    const t = async (text, o) => { calls.push(o.to); return { text: `x-${o.to}` }; };
    const out = await translationsFor('Hallo', 'de', many, t);
    assert.deepEqual(calls, ['en', 'es', 'fr', 'it', 'nl']);
    assert.equal(out.length, 5);
});

test('translationsFor always includes the read-aloud language, lines stay in saved order', async () => {
    const calls = [];
    const t = async (text, o) => { calls.push(o.to); return { text: `x-${o.to}` }; };
    const out = await translationsFor('Hallo', 'de', many, t, { speakLang: 'ko' });
    assert.deepEqual(calls, ['en', 'es', 'fr', 'it', 'ko']);
    assert.deepEqual(out.map(o => o.lang), ['en', 'es', 'fr', 'it', 'ko']);
    // already inside the cap: untouched
    calls.length = 0;
    await translationsFor('Hallo', 'de', many, t, { speakLang: 'fr' });
    assert.deepEqual(calls, ['en', 'es', 'fr', 'it', 'nl']);
    // the spoken language itself, or one the server does not offer, adds nothing
    calls.length = 0;
    await translationsFor('Hallo', 'de', many, t, { speakLang: 'de' });
    assert.deepEqual(calls, ['en', 'es', 'fr', 'it', 'nl']);
    calls.length = 0;
    await translationsFor('Hallo', 'de', many, t, { speakLang: 'vi' });
    assert.deepEqual(calls, ['en', 'es', 'fr', 'it', 'nl']);
});

test('resolveLanguage folds pt/zh variants for whisper and detect answers', async () => {
    assert.equal(await resolveLanguage('Ola', 'pt', ['en', 'pb'], async () => null), 'pb');
    assert.equal(await resolveLanguage('Ola', null, ['en', 'pb'], async () => ({ lang: 'pt', confidence: 0.8 })), 'pb');
    assert.equal(await resolveLanguage('Ni hao', null, ['en', 'zt'], async () => ({ lang: 'zh', confidence: 0.8 })), 'zt');
});

test('resolveLanguage takes the first candidate that is a server language', async () => {
    const d = { lang: 'fr', confidence: 0.9, candidates: [{ lang: 'fr', confidence: 0.9 }, { lang: 'de', confidence: 0.6 }] };
    assert.equal(await resolveLanguage('ok', null, ['en', 'de'], async () => d), 'de');
    const weak = { lang: 'fr', confidence: 0.9, candidates: [{ lang: 'fr', confidence: 0.9 }, { lang: 'de', confidence: 0.3 }] };
    assert.equal(await resolveLanguage('ok', null, ['en', 'de'], async () => weak), null);
});

test('phraseWhisper: a member who saved German is heard in German, translated captions or not', async () => {
    const { phraseWhisper } = await import('../core/translate/captions.js');
    // Translated captions on: multilingual, pinned when a language is saved, detected otherwise.
    assert.deepEqual(phraseWhisper({ translating: true, savedLanguage: 'de', multiAvailable: true, model: 'fast' }), { model: 'multilingual', language: 'de', whisperLang: 'de' });
    // Saved English: the English model, still marked English so the caption is translated from it.
    assert.deepEqual(phraseWhisper({ translating: true, savedLanguage: 'en', multiAvailable: true, model: 'multilingual', englishModel: 'accurate' }), { model: 'accurate', language: null, whisperLang: 'en' });
    assert.deepEqual(phraseWhisper({ translating: true, savedLanguage: null, multiAvailable: true, model: 'fast' }), { model: 'multilingual', language: 'auto', whisperLang: null });
    // Off: German still goes to the multilingual model (the English one made "I have been working with you" of it)...
    assert.deepEqual(phraseWhisper({ translating: false, savedLanguage: 'de', multiAvailable: true, model: 'fast' }), { model: 'multilingual', language: 'de', whisperLang: 'de' });
    // ...unless it is down; English speakers and members with no saved language keep the server's model.
    assert.deepEqual(phraseWhisper({ translating: false, savedLanguage: 'de', multiAvailable: false, model: 'fast' }), { model: 'fast', language: null, whisperLang: null });
    assert.deepEqual(phraseWhisper({ translating: false, savedLanguage: 'en', multiAvailable: true, model: 'accurate' }), { model: 'accurate', language: null, whisperLang: null });
    assert.deepEqual(phraseWhisper({ translating: false, savedLanguage: undefined, multiAvailable: true, model: 'fast' }), { model: 'fast', language: null, whisperLang: null });
});

test('the session re-reads the translation settings while it runs', () => {
    const src = readFileSync(new URL('../core/voice-transcription-manager.js', import.meta.url), 'utf8');
    assert.match(src, /await this\.refreshSettings\(\);/);
    assert.match(src, /SETTINGS_REFRESH_MS = 30_000/);
});

test('phraseWhisper: Parakeet when every language is one of its 25, else whisper as before', async () => {
    const { phraseWhisper, parakeetHears } = await import('../core/translate/captions.js');
    const otter = ['en', 'de', 'es', 'fr', 'it', 'nl', 'pb', 'pt'];
    const base = { multiAvailable: true, model: 'multilingual', englishModel: 'fast', parakeetAvailable: true };
    // Translated captions: everyone to Parakeet, the language read from the text.
    for (const savedLanguage of ['de', 'en', null]) {
        assert.deepEqual(phraseWhisper({ ...base, translating: true, savedLanguage, serverLanguages: otter }), { model: 'parakeet', language: null, whisperLang: null });
    }
    // A server language Parakeet does not know (Japanese): whisper, pinned as before.
    assert.deepEqual(phraseWhisper({ ...base, translating: true, savedLanguage: 'de', serverLanguages: ['en', 'ja'] }), { model: 'multilingual', language: 'de', whisperLang: 'de' });
    // Parakeet down: whisper.
    assert.deepEqual(phraseWhisper({ ...base, parakeetAvailable: false, translating: true, savedLanguage: 'de', serverLanguages: otter }), { model: 'multilingual', language: 'de', whisperLang: 'de' });
    // Not translating: a German speaker to Parakeet, an English one to the server's model.
    assert.deepEqual(phraseWhisper({ ...base, model: 'fast', translating: false, savedLanguage: 'de' }), { model: 'parakeet', language: null, whisperLang: null });
    assert.deepEqual(phraseWhisper({ ...base, model: 'fast', translating: false, savedLanguage: 'en' }), { model: 'fast', language: null, whisperLang: null });
    assert.ok(parakeetHears('pb') && parakeetHears('de') && !parakeetHears('ja') && !parakeetHears('no'));
});

test('resolveLanguage: too short to detect falls back to the saved language the server offers', async () => {
    const { resolveLanguage } = await import('../core/translate/captions.js');
    const unsure = async () => ({ lang: 'de', confidence: 0.2, candidates: [{ lang: 'de', confidence: 0.2 }] });
    assert.equal(await resolveLanguage('Hallo.', null, ['en', 'de'], unsure, 'de'), 'de');
    assert.equal(await resolveLanguage('Hallo.', null, ['en', 'de'], unsure, 'ja'), null);
    assert.equal(await resolveLanguage('Hallo.', null, ['en', 'de'], unsure), null);
    const sure = async () => ({ lang: 'en', confidence: 0.9, candidates: [{ lang: 'en', confidence: 0.9 }] });
    assert.equal(await resolveLanguage('No, that one.', null, ['en', 'de'], sure, 'de'), 'en');
});

test('audienceLanguages: translate into what the people in the call read', async () => {
    const { audienceLanguages } = await import('../core/translate/captions.js');
    const otter = ['en', 'de', 'es', 'fr', 'it', 'nl', 'pb', 'pt'];
    // Otter's call: two saved English, one German, one saved nothing (the server's first language, English).
    assert.deepEqual(audienceLanguages(otter, ['en', 'en', 'de', null]), ['en', 'de']);
    // Only a German speaker saved a language: English still comes along for the others.
    assert.deepEqual(audienceLanguages(otter, ['de', null]), ['en', 'de']);
    // Everyone saved German: German only (a German phrase then needs no translation at all).
    assert.deepEqual(audienceLanguages(otter, ['de', 'de']), ['de']);
    // A language the server doesn't offer counts as the server's first.
    assert.deepEqual(audienceLanguages(otter, ['ja']), ['en']);
    // The read-aloud language is always kept; nobody known means every server language.
    assert.deepEqual(audienceLanguages(otter, ['de'], 'es'), ['de', 'es']);
    assert.deepEqual(audienceLanguages(otter, []), otter);
    assert.deepEqual(audienceLanguages([], ['de']), []);
});
