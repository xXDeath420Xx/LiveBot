import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { LANGS, LANGUAGE_META, parseLanguageInput, voiceLangs, lineTag } from '../core/translate/langs.js';
import { FEATURE_SPECS } from '../core/feature-config-spec.js';
import { coerceChecks } from '../core/feature-config-checks.js';
import { handleMyLanguage } from '../commands/tools/tools-translate-prefs-handler.js';
import { buildReply } from '../core/translate/target.js';
import { captionContent } from '../core/translate/captions.js';
import { formatLines, handleAutoTranslate, _resetAutoTranslate } from '../core/translate/auto-translate.js';
import { handleTranslateReaction, _resetDedupe } from '../core/translate/reaction-translate.js';
import { speakTranslation } from '../core/translate/voice-speak.js';

beforeEach(() => { _resetAutoTranslate(); _resetDedupe(); });

const FIELD = (k) => FEATURE_SPECS.translation.fields.find((f) => f.key === k);

test('dashboard languages field lists all 50 languages by English label', () => {
    const opts = FIELD('languages').options;
    assert.equal(opts.length, 50);
    assert.deepEqual(opts.map((o) => o.value), LANGS);
    for (const o of opts) assert.equal(o.label, LANGUAGE_META[o.value].label);
    // saved order follows table order (coerceChecks sorts by option order)
    assert.deepEqual(JSON.parse(coerceChecks(FIELD('languages'), ['es', 'en', 'eo'])), ['en', 'eo', 'es']);
});

test('voice_speak_language lists only languages with a voice', () => {
    const opts = FIELD('voice_speak_language').options;
    assert.deepEqual(opts.map((o) => o.value), voiceLangs());
    assert.ok(!opts.some((o) => o.value === 'ja'));
    assert.ok(opts.some((o) => o.value === 'fr'));
});

test('parseLanguageInput accepts code, label, native name, locale, aliases, any case', () => {
    const cases = {
        french: 'fr', 'Français': 'fr', FR: 'fr', brazilian: 'pb', 'Portuguese (Brazil)': 'pb', 'pt-BR': 'pb',
        'traditional chinese': 'zt', 'simplified chinese': 'zh', norwegian: 'nb', '  Deutsch ': 'de',
        'Use my Discord language': 'auto', auto: 'auto', discord: 'auto', esperanto: 'eo', klingon: null, '': null,
    };
    for (const [input, want] of Object.entries(cases)) assert.equal(parseLanguageInput(input), want, input);
});

function ix(value) {
    const replies = [];
    return { replies, user: { id: 'u1' }, options: { getString: () => value }, reply: async (p) => { replies.push(p); } };
}

test('my-language resolves free text, stores the code, replies with the English label', async () => {
    for (const [text, code, label] of [['french', 'fr', 'French'], ['Brazilian', 'pb', 'Portuguese (Brazil)'], ['pt-BR', 'pb', 'Portuguese (Brazil)'], ['Deutsch', 'de', 'German']]) {
        const calls = []; const i = ix(text);
        await handleMyLanguage(i, { setUserLanguage: async (...a) => calls.push(a) });
        assert.deepEqual(calls, [['u1', code]], text);
        assert.equal(i.replies[0].content, `Translations for you will be in ${label}.`);
    }
});

test('my-language unknown input gets the helpful reply and saves nothing', async () => {
    const calls = []; const i = ix('klingon');
    await handleMyLanguage(i, { setUserLanguage: async (...a) => calls.push(a) });
    assert.equal(calls.length, 0);
    assert.equal(i.replies[0].content, "I don't know that language. Try a name like French, Deutsch, or pt-BR.");
});

test('lineTag: flag, or the English label for a flagless language', () => {
    assert.equal(lineTag('fr'), '🇫🇷');
    for (const c of ['eo', 'eu', 'gl']) assert.equal(LANGUAGE_META[c].flag, null);
    assert.equal(lineTag('eo'), 'Esperanto:');
    assert.equal(lineTag('gl'), 'Galician:');
});

test('formatLines and captions show "Esperanto:" for a flagless language', () => {
    assert.equal(formatLines([{ lang: 'eo', text: 'saluton' }]), 'Esperanto: saluton');
    assert.equal(captionContent({ text: 'Hallo', translations: [{ lang: 'eo', text: 'Saluton' }] }), 'Hallo\n-# Esperanto: Saluton');
});

test('right-click reply header and buttons cope with a flagless language', async () => {
    const r = await buildReply({ text: 'hallo', to: 'eo', languages: ['en', 'eo'], translate: async () => ({ text: 'saluton', from: 'de' }) });
    assert.ok(r.content.startsWith('**Translated from German** 🇩🇪→Esperanto:'), r.content);
    assert.ok(!r.content.includes('null'));
    const same = await buildReply({ text: 'hello', to: 'en', languages: ['en', 'eo', 'eu', 'fr'], translate: async () => ({ text: 'hello', from: 'en' }) });
    const buttons = same.components[0].components.map((b) => b.toJSON());
    const eo = buttons.find((b) => b.custom_id.endsWith(':eo'));
    assert.equal(eo.emoji, undefined);
    assert.equal(eo.label, 'Esperanto');
    assert.ok(buttons.find((b) => b.custom_id.endsWith(':fr')).emoji);
});

test('reaction reply line leads with the flag', async () => {
    const sent = [];
    const d = {
        getConfig: async () => ({ enabled: 1, reactions: 1, languages: ['en', 'de'], reaction_delete_after_min: 0 }),
        prefsOf: async () => ({}), isVoiceOptedOut: async () => false, now: () => 1000, logWarn: async () => {},
        translate: async () => ({ text: 'hello how are you', from: 'de' }), setTimer: () => null,
    };
    const message = { id: 'm9', guildId: 'g1', content: 'hallo wie geht es dir', author: { id: 'a', bot: false }, partial: false, reply: async (p) => { sent.push(p); return {}; } };
    await handleTranslateReaction({ partial: false, emoji: { name: '🇬🇧' }, message }, { id: 'u1', bot: false, displayName: 'Ann' }, d);
    assert.ok(sent[0]?.content.startsWith('🇬🇧 hello'), JSON.stringify(sent));
});

test('auto-translate replies into at most 5 targets, in saved order, excluding the detected one', async () => {
    const languages = ['de', 'fr', 'it', 'nl', 'pl', 'ru', 'sv', 'tr', 'uk', 'vi', 'ja', 'ko'];
    const asked = []; const replies = [];
    const message = {
        id: 'm1', guildId: 'g1', channelId: 'c1', content: 'hallo wie geht es dir heute', author: { id: 'a1', bot: false }, partial: false,
        reply: async (p) => { replies.push(p); return { id: 'r1' }; },
    };
    await handleAutoTranslate(message, {
        getConfig: async () => ({ enabled: 1, languages, auto_channels: ['c1'] }), prefsOf: async () => ({}), isVoiceOptedOut: async () => false,
        detect: async () => ({ lang: 'de', confidence: 0.9 }), canTranslate: async () => true, now: () => 1000, logWarn: async () => {},
        translate: async (t, o) => { asked.push(o.to); return { text: `x ${o.to} text`, from: 'de', to: o.to }; },
    });
    assert.deepEqual(asked, ['fr', 'it', 'nl', 'pl', 'ru']);
    assert.equal(replies[0].content.split('\n').length, 5);
});

test('read-aloud with a voiceless language stays silent and never errors', async () => {
    const calls = [];
    const d = { isMusicBusy: () => false, pending: () => 0, isOptedOut: () => false, speak: async (a) => { calls.push(a); return true; } };
    const base = { guild: { id: 'g', client: {} }, channel: { id: 'v' }, detected: 'en', deps: d };
    assert.equal(await speakTranslation({ ...base, text: 'konnichiwa', lang: 'ja' }), false);
    assert.equal(calls.length, 0);
    assert.equal(await speakTranslation({ ...base, text: 'bonjour', lang: 'fr' }), true);
    assert.equal(calls[0].voice, 'siwis');
});
