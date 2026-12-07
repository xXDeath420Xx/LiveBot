import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskTokens, unmaskTokens, restoreTokens, isTranslatable, splitChunks, isWorthAutoTranslating, sameTextLoosely } from '../core/translate/text.js';
import { LANGS, LANGUAGE_META, langForFlag, localeToLang, langFromWhisperName } from '../core/translate/langs.js';

test('masks and restores mentions, URLs and code exactly', () => {
    const src = 'hi <@123> see https://x.y/z `code` :)';
    const { masked, tokens } = maskTokens(src);
    assert.ok(!masked.includes('<@123>') && !masked.includes('https://x.y/z') && !masked.includes('`code`'));
    assert.deepEqual(tokens, ['<@123>', 'https://x.y/z', '`code`']);
    const translated = masked.replace('hi', 'hola').replace('see', 'mira');
    const out = unmaskTokens(translated, tokens);
    assert.equal(out, 'hola <@123> mira https://x.y/z `code` :)');
});

test('masks emoji, roles, channels, timestamps and fenced code', () => {
    const src = 'a <:wave:99> b <a:dance:5> <@&7> <#8> <t:1700000000:R> ```js\nlet x = 1;\n``` end';
    const { masked, tokens } = maskTokens(src);
    assert.equal(tokens.length, 6);
    assert.equal(unmaskTokens(masked, tokens), src);
});

test('unmask tolerates spaces added around the placeholder index', () => {
    const { masked, tokens } = maskTokens('x <@1> y');
    const mangled = masked.replace(/(\S)(\d+)(\S)/, '$1 $2 $3');
    assert.equal(unmaskTokens(mangled, tokens), 'x <@1> y');
});

test('skips non-text', () => {
    assert.equal(isTranslatable('<@1> <:a:2> https://t.co'), false);
    assert.equal(isTranslatable('ok'), false);
    assert.equal(isTranslatable(''), false);
    assert.equal(isTranslatable(null), false);
    assert.equal(isTranslatable('Hola amigos'), true);
    assert.equal(isTranslatable('<@1> Guten Morgen'), true);
});

test('splits long text into chunks of at most max that join back', () => {
    const src = 'a. '.repeat(1000);
    const chunks = splitChunks(src, 1800);
    assert.ok(chunks.length > 1);
    for (const c of chunks) assert.ok(c.length <= 1800);
    assert.equal(chunks.join(''), src);
});

test('splits text with no spaces by hard cut, short text unchanged', () => {
    const src = 'x'.repeat(4000);
    const chunks = splitChunks(src, 1800);
    assert.deepEqual(chunks.map(c => c.length), [1800, 1800, 400]);
    assert.equal(chunks.join(''), src);
    assert.deepEqual(splitChunks('short'), ['short']);
});

test('langs: codes and metadata', () => {
    assert.equal(LANGS.length, 50);
    for (const c of ['en', 'de', 'es']) assert.ok(LANGS.includes(c));
    for (const c of LANGS) {
        const m = LANGUAGE_META[c];
        assert.ok(m.name && m.label && m.google);
        assert.ok(m.flag === null ? m.flags.length === 0 : m.flags.includes(m.flag));
    }
});

test('langs: flag, locale and whisper mapping', () => {
    assert.equal(langForFlag('🇬🇧'), 'en');
    assert.equal(langForFlag('🇺🇸'), 'en');
    assert.equal(langForFlag('🇩🇪'), 'de');
    assert.equal(langForFlag('🇦🇹'), 'de');
    assert.equal(langForFlag('🇨🇭'), 'de');
    assert.equal(langForFlag('🇪🇸'), 'es');
    assert.equal(langForFlag('🇲🇽'), 'es');
    assert.equal(langForFlag('🇫🇷'), 'fr');
    assert.equal(langForFlag('🇨🇦'), null);
    assert.equal(langForFlag(null), null);
    assert.equal(localeToLang('en-US'), 'en');
    assert.equal(localeToLang('en-GB'), 'en');
    assert.equal(localeToLang('de'), 'de');
    assert.equal(localeToLang('es-ES'), 'es');
    assert.equal(localeToLang('es-419'), 'es');
    assert.equal(localeToLang('fr'), 'fr');
    assert.equal(localeToLang('xx'), null);
    assert.equal(localeToLang(undefined), null);
    assert.equal(langFromWhisperName('english'), 'en');
    assert.equal(langFromWhisperName('German'), 'de');
    assert.equal(langFromWhisperName('spanish'), 'es');
    assert.equal(langFromWhisperName('french'), 'fr');
    assert.equal(langFromWhisperName('klingon'), null);
});

test('a literal [n] in the message is not mistaken for a placeholder', () => {
    const src = 'item [0] and <@5> see [1]';
    const { masked, tokens } = maskTokens(src);
    assert.equal(unmaskTokens(masked, tokens), src);
    assert.equal(unmaskTokens('see [9]', tokens), 'see [9]');
});

test('restoreTokens appends tokens whose placeholder is missing, in order', () => {
    const tokens = ['<@1>', 'https://a.b', '`c`'];
    assert.equal(restoreTokens('x [1] y', tokens), 'x https://a.b y <@1> `c`');
    assert.equal(restoreTokens('[0] [1] [2]', tokens), '<@1> https://a.b `c`');
    assert.equal(restoreTokens('plain', []), 'plain');
});

// ---- fix wave: spoilers and the auto-channel gate ----

test('a ||spoiler|| is masked out and restored exactly', () => {
    const src = 'I think the killer is ||the butler|| in the end';
    const { masked, tokens } = maskTokens(src);
    assert.ok(!masked.includes('butler'));
    assert.deepEqual(tokens, ['||the butler||']);
    assert.equal(unmaskTokens(masked, tokens), src);
    const two = maskTokens('a ||one\ntwo|| b ||three||');
    assert.deepEqual(two.tokens, ['||one\ntwo||', '||three||']);
});

test('isWorthAutoTranslating: at least 2 words and 8 letters outside tokens', () => {
    for (const t of ['lol', 'nice', 'yes', 'nice one', 'Ja', 'ok cool', '<@123456789> hello', '||spoiler words here|| ok', 'https://a.b/c hello']) {
        assert.equal(isWorthAutoTranslating(t), false, t);
    }
    for (const t of ['Guten Morgen zusammen', 'hallo wie geht es dir', 'buenos dias amigos', 'nice work team <@1>']) {
        assert.equal(isWorthAutoTranslating(t), true, t);
    }
    assert.equal(isWorthAutoTranslating(''), false);
    assert.equal(isWorthAutoTranslating(null), false);
});

test('sameTextLoosely ignores case, punctuation and whitespace', () => {
    assert.equal(sameTextLoosely('Hallo, Welt!', 'hallo welt'), true);
    assert.equal(sameTextLoosely('Hallo  Welt', 'HALLOWELT.'), true);
    assert.equal(sameTextLoosely('Hallo Welt', 'Hello world'), false);
});
