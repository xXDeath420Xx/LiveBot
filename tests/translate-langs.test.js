import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    LANGS, LANGUAGE_META, langForFlag, localeToLang, langFromWhisperName,
    whisperCode, googleCode, voiceFor, voiceLangs, langFromGoogleCode,
} from '../core/translate/langs.js';

test('LANGS holds the 50 LibreTranslate codes in table order, each with full meta', () => {
    assert.equal(LANGS.length, 50);
    assert.equal(new Set(LANGS).size, 50);
    assert.deepEqual(LANGS.slice(0, 4), ['en', 'ar', 'az', 'bg']);
    assert.equal(LANGS.at(-1), 'zt');
    for (const c of LANGS) {
        const m = LANGUAGE_META[c];
        assert.ok(m, c);
        assert.ok(m.name && m.label, `${c} name/label`);
        assert.ok(Array.isArray(m.flags) && Array.isArray(m.locales), `${c} arrays`);
        assert.equal(m.flag, m.flags[0] ?? null, `${c} flag is the first flag or null`);
        assert.ok(m.google, `${c} google`);
        assert.ok(m.voice === null || typeof m.voice === 'string');
        assert.ok(m.whisper === null || typeof m.whisper === 'string');
    }
    assert.equal(LANGUAGE_META.pb.label, 'Portuguese (Brazil)');
    assert.equal(LANGUAGE_META.ja.name, '日本語');
    assert.equal(LANGUAGE_META.ar.name, 'العربية');
    assert.equal(LANGUAGE_META.eo.flag, null);
    assert.deepEqual(LANGUAGE_META.eo.flags, []);
});

test('one flag, one language', () => {
    const seen = new Map();
    for (const c of LANGS) {
        for (const f of LANGUAGE_META[c].flags) {
            assert.ok(!seen.has(f), `${f} claimed by ${seen.get(f)} and ${c}`);
            seen.set(f, c);
            assert.equal(langForFlag(f), c);
        }
    }
});

test('flag reactions: Brazil, Portugal and Ireland go to their own languages', () => {
    assert.equal(langForFlag('🇧🇷'), 'pb');
    assert.equal(langForFlag('🇵🇹'), 'pt');
    assert.equal(langForFlag('🇮🇪'), 'ga');
    assert.equal(langForFlag('🇬🇧'), 'en');
    assert.equal(langForFlag('🇺🇸'), 'en');
    assert.equal(langForFlag('🇨🇦'), null);
    assert.equal(langForFlag('🇹🇼'), 'zt');
    assert.equal(langForFlag('🇨🇳'), 'zh');
    assert.equal(langForFlag(null), null);
});

test('Discord locales: exact locale first, then base code', () => {
    assert.equal(localeToLang('pt-BR'), 'pb');
    assert.equal(localeToLang('pt'), 'pt');
    assert.equal(localeToLang('pt-PT'), 'pt');
    assert.equal(localeToLang('zh-TW'), 'zt');
    assert.equal(localeToLang('zh-CN'), 'zh');
    assert.equal(localeToLang('zh'), 'zh');
    assert.equal(localeToLang('no'), 'nb');
    assert.equal(localeToLang('sv-SE'), 'sv');
    assert.equal(localeToLang('en-US'), 'en');
    assert.equal(localeToLang('es-419'), 'es');
    assert.equal(localeToLang('fr'), 'fr');
    assert.equal(localeToLang('ja'), 'ja');
    assert.equal(localeToLang('xx'), null);
    assert.equal(localeToLang(undefined), null);
});

test('whisper names map back to a language', () => {
    assert.equal(langFromWhisperName('english'), 'en');
    assert.equal(langFromWhisperName('German'), 'de');
    assert.equal(langFromWhisperName('french'), 'fr');
    assert.equal(langFromWhisperName('portuguese'), 'pt');
    assert.equal(langFromWhisperName('chinese'), 'zh');
    assert.equal(langFromWhisperName('norwegian'), 'nb');
    assert.equal(langFromWhisperName('hebrew'), 'he');
    assert.equal(langFromWhisperName('esperanto'), null);
    assert.equal(langFromWhisperName(' Japanese '), 'ja');
    assert.equal(langFromWhisperName(7), null);
});

test('whisperCode', () => {
    assert.equal(whisperCode('eo'), null);
    assert.equal(whisperCode('ga'), null);
    assert.equal(whisperCode('ky'), null);
    assert.equal(whisperCode('pb'), 'pt');
    assert.equal(whisperCode('zt'), 'zh');
    assert.equal(whisperCode('nb'), 'no');
    assert.equal(whisperCode('de'), 'de');
    assert.equal(whisperCode('nope'), null);
});

test('googleCode', () => {
    assert.equal(googleCode('pb'), 'pt');
    assert.equal(googleCode('zt'), 'zh-TW');
    assert.equal(googleCode('zh'), 'zh-CN');
    assert.equal(googleCode('he'), 'iw');
    assert.equal(googleCode('nb'), 'no');
    assert.equal(googleCode('de'), 'de');
    assert.equal(googleCode('unknown'), 'unknown');
});

test('langFromGoogleCode maps Google detection back to our codes', () => {
    assert.equal(langFromGoogleCode('iw'), 'he');
    assert.equal(langFromGoogleCode('zh-CN'), 'zh');
    assert.equal(langFromGoogleCode('zh-TW'), 'zt');
    assert.equal(langFromGoogleCode('pt'), 'pt');
    assert.equal(langFromGoogleCode('de'), 'de');
    assert.equal(langFromGoogleCode('xx'), null);
    assert.equal(langFromGoogleCode(null), null);
});

test('voices', () => {
    assert.equal(voiceFor('ja'), null);
    assert.equal(voiceFor('fr'), 'siwis');
    assert.equal(voiceFor('en'), 'ryan');
    assert.equal(voiceFor('pt'), 'tugão');
    assert.equal(voiceFor('nope'), null);
    const v = voiceLangs();
    assert.ok(v.includes('fr') && v.includes('en') && v.includes('ar'));
    assert.ok(!v.includes('ja') && !v.includes('eo') && !v.includes('zt'));
    assert.equal(v.length, LANGS.filter((c) => LANGUAGE_META[c].voice).length);
});

// ---- fix wave: variant folding, candidate picking, parseLanguageInput ----
import { matchServerLang, normalizeDetected, pickServerCandidate, parseLanguageInput as parseInput, MAX_TARGETS } from '../core/translate/langs.js';
import { readFileSync } from 'node:fs';

test('normalizeDetected: zh-Hans to zh, zh-Hant to zt, pt-BR to pb, unknown passes through', () => {
    assert.equal(normalizeDetected('zh-Hans'), 'zh');
    assert.equal(normalizeDetected('zh-Hant'), 'zt');
    assert.equal(normalizeDetected('pt-BR'), 'pb');
    assert.equal(normalizeDetected('de'), 'de');
    assert.equal(normalizeDetected('xx'), 'xx');
});

test('matchServerLang folds pt/pb and zh/zt, exact wins', () => {
    assert.equal(matchServerLang('pt', ['en', 'pb']), 'pb');
    assert.equal(matchServerLang('pb', ['en', 'pt']), 'pt');
    assert.equal(matchServerLang('zh', ['en', 'zt']), 'zt');
    assert.equal(matchServerLang('zt', ['en', 'zh']), 'zh');
    assert.equal(matchServerLang('pt', ['pb', 'pt']), 'pt');
    assert.equal(matchServerLang('de', ['en', 'pb']), null);
    assert.equal(matchServerLang('pt', ['en', 'de']), null);
    assert.equal(matchServerLang(null, ['en']), null);
    assert.equal(MAX_TARGETS, 5);
});

test('pickServerCandidate: first candidate in the server languages with enough confidence, folded', () => {
    const d = { lang: 'fr', confidence: 0.9, candidates: [{ lang: 'fr', confidence: 0.9 }, { lang: 'pt', confidence: 0.6 }, { lang: 'en', confidence: 0.55 }] };
    assert.deepEqual(pickServerCandidate(d, ['en', 'pb']), { lang: 'pb', confidence: 0.6 });
    assert.deepEqual(pickServerCandidate(d, ['en', 'de']), { lang: 'en', confidence: 0.55 });
    assert.equal(pickServerCandidate(d, ['de']), null);
    assert.equal(pickServerCandidate({ ...d, candidates: [{ lang: 'en', confidence: 0.4 }] }, ['en']), null);
    assert.deepEqual(pickServerCandidate({ lang: 'de', confidence: 0.8 }, ['de']), { lang: 'de', confidence: 0.8 });
    assert.equal(pickServerCandidate(null, ['de']), null);
});

test('parseLanguageInput folds accents and sends bare locales through localeToLang', () => {
    const cases = {
        francais: 'fr', espanol: 'es', portugues: 'pt', 'portugues (brasil)': 'pb', 'Türkçe': 'tr', turkce: 'tr', 'ESPAÑOL': 'es',
        nn: 'nb', no: 'nb', zh_HK: 'zt', 'zh-Hans': 'zh', farsi: 'fa', filipino: 'tl', pt_BR: 'pb', klingon: null, xx: null,
    };
    for (const [input, want] of Object.entries(cases)) assert.equal(parseInput(input), want, input);
});

test('parseLanguageInput: every native name and label still resolves to its own language', () => {
    for (const c of LANGS) {
        assert.equal(parseInput(LANGUAGE_META[c].name), c, LANGUAGE_META[c].name);
        assert.equal(parseInput(LANGUAGE_META[c].label), c, LANGUAGE_META[c].label);
        assert.equal(parseInput(c), c, c);
    }
});

test('run-libretranslate.sh LOAD_ONLY equals LANGS, and --update-models is opt-in', () => {
    const sh = readFileSync(new URL('../scripts/translator/run-libretranslate.sh', import.meta.url), 'utf8');
    const m = sh.match(/^LOAD_ONLY="([^"]+)"/m);
    assert.ok(m, 'LOAD_ONLY line');
    assert.equal(m[1], LANGS.join(','));
    assert.match(sh, /UPDATE_MODELS:-0\}" = "1"/);
    assert.ok(!/--load-only "\$LOAD_ONLY" --update-models/.test(sh), '--update-models must not be unconditional');
    assert.match(sh, /UPDATE_MODELS=1/); // documented in the header
});
