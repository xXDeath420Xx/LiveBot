import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTranslator } from '../core/translate/translator.js';

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

function libreFetch(calls, { fail = false } = {}) {
    return async (url, opts) => {
        const body = JSON.parse(opts.body);
        calls.push({ url, body });
        if (fail) return json({ error: 'down' }, 503);
        if (url.endsWith('/detect')) return json([{ language: 'de', confidence: 92 }]);
        return json({ translatedText: `T(${body.q})`, detectedLanguage: { language: 'de', confidence: 90 } });
    };
}

const noGoogle = async () => { throw new Error('google must not be called'); };

test('libre first: engine libre and from taken from detectedLanguage', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle });
    const r = await t.translate('Guten Morgen', { to: 'en' });
    assert.deepEqual(r, { text: 'T(Guten Morgen)', from: 'de', to: 'en', engine: 'libre' });
    assert.equal(calls[0].url, 'http://x/translate');
    assert.deepEqual(calls[0].body, { q: 'Guten Morgen', source: 'auto', target: 'en', format: 'text' });
});

test('mentions and URLs are masked before libre and restored after', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle });
    const r = await t.translate('hola <@123> mira https://x.y/z', { to: 'en' });
    assert.ok(!calls[0].body.q.includes('<@123>') && !calls[0].body.q.includes('https://x.y/z'));
    assert.ok(r.text.includes('<@123>') && r.text.includes('https://x.y/z'));
});

test('falls back to google when libre returns 503', async () => {
    const calls = [];
    const google = async (q, { from, to }) => ({ text: `G(${q})`, from: 'de' });
    const t = createTranslator({ fetchImpl: libreFetch(calls, { fail: true }), libreUrl: 'http://x', google });
    const r = await t.translate('Guten Morgen', { to: 'en' });
    assert.equal(r.engine, 'google');
    assert.equal(r.text, 'G(Guten Morgen)');
    assert.equal(r.from, 'de');
});

test('falls back to google when fetch throws', async () => {
    const google = async (q) => ({ text: `G(${q})`, from: 'es' });
    const t = createTranslator({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, libreUrl: 'http://x', google });
    const r = await t.translate('Hola amigos', { to: 'en' });
    assert.equal(r.engine, 'google');
});

test('null when both fail', async () => {
    const t = createTranslator({
        fetchImpl: libreFetch([], { fail: true }), libreUrl: 'http://x',
        google: async () => { throw new Error('429'); },
    });
    assert.equal(await t.translate('Guten Morgen', { to: 'en' }), null);
});

test('cache: a second identical call does no fetch', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle });
    const a = await t.translate('Guten Morgen', { to: 'en' });
    const n = calls.length;
    const b = await t.translate('Guten Morgen', { to: 'en' });
    assert.equal(calls.length, n);
    assert.deepEqual(b, a);
});

test('same source and target language returns the original untranslated', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle });
    const r = await t.translate('Guten Morgen', { to: 'de' });
    assert.deepEqual(r, { text: 'Guten Morgen', from: 'de', to: 'de', engine: 'libre' });
});

test('long text is chunked, translated in order and joined with a space', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle });
    const src = 'Hallo Welt. '.repeat(400);
    const r = await t.translate(src, { to: 'en', from: 'de' });
    assert.ok(calls.length > 1);
    assert.equal(r.text, calls.map(c => `T(${c.body.q})`).join(' '));
});

test('rate limit: the 21st background call in the same second is refused, user priority passes', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle, now: () => 1000 });
    for (let i = 0; i < 20; i++) {
        assert.ok(await t.translate(`Guten Morgen ${i}`, { to: 'en', guildId: 'g1' }), `call ${i}`);
    }
    assert.equal(await t.translate('Guten Morgen 21', { to: 'en', guildId: 'g1' }), null);
    assert.ok(await t.translate('Guten Morgen 22', { to: 'en', guildId: 'g1', priority: 'user' }));
    assert.equal(t.allow('g1', 'background'), false);
    assert.equal(t.allow('g1', 'user'), true);
    assert.equal(t.allow('g2', 'background'), true);
});

test('rate limit refills over time', async () => {
    let clock = 1000;
    const t = createTranslator({ fetchImpl: libreFetch([], {}), libreUrl: 'http://x', google: noGoogle, now: () => clock });
    for (let i = 0; i < 20; i++) assert.equal(t.allow('g', 'background'), true);
    assert.equal(t.allow('g', 'background'), false);
    clock += 2000;
    assert.equal(t.allow('g', 'background'), true);
});

test('detect maps libre /detect to lang and 0-1 confidence', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle });
    assert.deepEqual(await t.detect('Guten Morgen'), { lang: 'de', confidence: 0.92, candidates: [{ lang: 'de', confidence: 0.92 }] });
    assert.equal(calls[0].url, 'http://x/detect');
    assert.deepEqual(calls[0].body, { q: 'Guten Morgen' });
});

test('detect returns null when libre is down', async () => {
    const t = createTranslator({ fetchImpl: libreFetch([], { fail: true }), libreUrl: 'http://x', google: noGoogle });
    assert.equal(await t.detect('Guten Morgen'), null);
});

test('cache is an LRU: a hit refreshes, the least recently used entry is evicted first', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle, cacheMax: 2 });
    await t.translate('Guten Morgen eins', { to: 'en' });   // A
    await t.translate('Guten Morgen zwei', { to: 'en' });   // B
    await t.translate('Guten Morgen eins', { to: 'en' });   // hit A -> B is now oldest
    await t.translate('Guten Morgen drei', { to: 'en' });   // C evicts B
    let n = calls.length;
    await t.translate('Guten Morgen eins', { to: 'en' });
    assert.equal(calls.length, n, 'A still cached');
    await t.translate('Guten Morgen drei', { to: 'en' });
    assert.equal(calls.length, n, 'C still cached');
    await t.translate('Guten Morgen zwei', { to: 'en' });
    assert.equal(calls.length, n + 1, 'B was evicted');
});

test('cache entries expire after the TTL', async () => {
    let clock = 0;
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle, now: () => clock, rate: { perMin: 6000, burst: 1000 } });
    await t.translate('Guten Morgen', { to: 'en' });
    clock = 59 * 60 * 1000;
    await t.translate('Guten Morgen', { to: 'en' });
    assert.equal(calls.length, 1, 'still cached just under 1 h');
    clock = 59 * 60 * 1000 + 61 * 60 * 1000;
    await t.translate('Guten Morgen', { to: 'en' });
    assert.equal(calls.length, 2, 'expired');
});

test('cache key is the target plus text: another target is a miss', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle });
    await t.translate('Guten Morgen', { to: 'en' });
    await t.translate('Guten Morgen', { to: 'es' });
    assert.equal(calls.length, 2);
});

test('a placeholder the engine drops is appended back, in original order', async () => {
    const fetchImpl = async (url, opts) => {
        const body = JSON.parse(opts.body);
        return json({ translatedText: 'Hello there', detectedLanguage: { language: 'es', confidence: 90 } });
    };
    const t = createTranslator({ fetchImpl, libreUrl: 'http://x', google: noGoogle });
    const r = await t.translate('Hola <@123> mira https://x.y/z y `code` gracias', { to: 'en' });
    assert.equal(r.text, 'Hello there <@123> https://x.y/z `code`');
});

test('only the dropped token is appended when the engine keeps the others', async () => {
    const fetchImpl = async (url, opts) => {
        const body = JSON.parse(opts.body);
        return json({ translatedText: body.q.replace('[0]', '').replace('Hola', 'Hello'), detectedLanguage: { language: 'es', confidence: 90 } });
    };
    const t = createTranslator({ fetchImpl, libreUrl: 'http://x', google: noGoogle });
    const r = await t.translate('Hola <@1> amigos <@2>', { to: 'en' });
    assert.equal(r.text, 'Hello  amigos <@2> <@1>');
});

// ---- fix wave: spoilers, a voice bucket of its own, one log a minute, a non-consuming peek ----

test('a ||spoiler|| never reaches the engine and comes back exactly', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle });
    const r = await t.translate('I think the killer is ||the butler|| in the end', { to: 'en' });
    assert.ok(!calls[0].body.q.includes('butler'));
    assert.equal(r.text, 'T(I think the killer is ||the butler|| in the end)');
    assert.ok(r.text.includes('||the butler||'));
});

test('voice captions have their own bucket: exhausting it leaves text available', async () => {
    const calls = [];
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google: noGoogle, now: () => 0, rate: { perMin: 60, burst: 3 } });
    for (let i = 0; i < 3; i++) assert.ok(await t.translate(`voice phrase ${i}`, { to: 'en', guildId: 'g1', bucket: 'voice' }));
    assert.equal(await t.translate('voice phrase 99', { to: 'en', guildId: 'g1', bucket: 'voice' }), null, 'voice bucket is empty');
    assert.ok(await t.translate('a text message', { to: 'en', guildId: 'g1' }), 'text bucket untouched');
    // and the other way round
    for (let i = 0; i < 2; i++) assert.ok(await t.translate(`more text ${i}`, { to: 'en', guildId: 'g1' }));
    assert.equal(await t.translate('text again', { to: 'en', guildId: 'g1' }), null);
    assert.equal(t.allow('g1', 'background', 'voice'), false);
    assert.equal(t.allow('g2', 'background', 'voice'), true, 'other guilds have their own');
});

test('canAllow only looks: it never consumes a token', () => {
    const t = createTranslator({ fetchImpl: libreFetch([]), libreUrl: 'http://x', google: noGoogle, now: () => 0, rate: { perMin: 60, burst: 2 } });
    for (let i = 0; i < 10; i++) assert.equal(t.canAllow('g1', 'background'), true);
    assert.equal(t.allow('g1'), true);
    assert.equal(t.canAllow('g1'), true);
    assert.equal(t.allow('g1'), true);
    assert.equal(t.canAllow('g1'), false);
    assert.equal(t.canAllow('g1', 'user'), true, 'a person asking always passes');
});

test('going over the limit logs once a minute per guild and bucket', async () => {
    let clock = 1000;
    const logs = [];
    const logger = { warn: (msg) => logs.push(msg) };
    const t = createTranslator({ fetchImpl: libreFetch([]), libreUrl: 'http://x', google: noGoogle, now: () => clock, rate: { perMin: 0, burst: 1 }, logger });
    assert.equal(t.allow('g1'), true);
    for (let i = 0; i < 5; i++) assert.equal(t.allow('g1'), false);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /g1.*over the translation limit/);
    for (let i = 0; i < 5; i++) t.canAllow('g1');
    assert.equal(logs.length, 1, 'peeks share the allowance');
    assert.equal(t.allow('g1', 'background', 'voice'), true);
    for (let i = 0; i < 3; i++) t.allow('g1', 'background', 'voice');
    assert.equal(logs.length, 2, 'the voice bucket logs separately');
    assert.match(logs[1], /g1:voice/);
    clock += 61000;
    t.allow('g1');
    assert.equal(logs.length, 3, 'a minute later it logs again');
    clock += 1000;
    t.allow('g1');
    assert.equal(logs.length, 3);
});

test('a logger that throws never breaks the limiter', () => {
    const t = createTranslator({ fetchImpl: libreFetch([]), libreUrl: 'http://x', google: noGoogle, now: () => 0, rate: { perMin: 0, burst: 0 }, logger: { warn() { throw new Error('boom'); } } });
    assert.equal(t.allow('g1'), false);
});

// ---- fix wave: codes LibreTranslate reports under names we do not use, and top-3 candidates ----
const detectFetch = (list) => async (url) => (url.endsWith('/detect') ? json(list) : json({ translatedText: 'x', detectedLanguage: { language: list[0]?.language, confidence: 90 } }));

test('detect maps zh-Hans to zh, zh-Hant to zt and pt-BR to pb', async () => {
    for (const [code, want] of [['zh-Hans', 'zh'], ['zh-Hant', 'zt'], ['pt-BR', 'pb'], ['pt', 'pt'], ['xx', 'xx']]) {
        const t = createTranslator({ fetchImpl: detectFetch([{ language: code, confidence: 80 }]), libreUrl: 'http://x', google: noGoogle });
        assert.equal((await t.detect('some text')).lang, want, code);
    }
});

test('detect keeps the top 3 candidates, normalised, best first', async () => {
    const list = [{ language: 'zh-Hans', confidence: 70 }, { language: 'pt-BR', confidence: 60 }, { language: 'de', confidence: 40 }, { language: 'fr', confidence: 10 }];
    const t = createTranslator({ fetchImpl: detectFetch(list), libreUrl: 'http://x', google: noGoogle });
    const d = await t.detect('short text');
    assert.deepEqual(d.candidates, [{ lang: 'zh', confidence: 0.7 }, { lang: 'pb', confidence: 0.6 }, { lang: 'de', confidence: 0.4 }]);
    assert.equal(d.lang, 'zh');
    assert.equal(d.confidence, 0.7);
});

test('translate normalises the detected source language from libre', async () => {
    for (const [code, want] of [['zh-Hans', 'zh'], ['zh-Hant', 'zt'], ['pt-BR', 'pb']]) {
        const t = createTranslator({ fetchImpl: detectFetch([{ language: code, confidence: 90 }]), libreUrl: 'http://x', google: noGoogle });
        const r = await t.translate(`some text for ${code}`, { to: 'en' });
        assert.equal(r.from, want, code);
    }
});

// ---- engine failures are logged without the text being translated ----
test('both engines down: two warnings with the error kind, status and language pair, never the text', async () => {
    const logs = [];
    const logger = { warn: (msg, meta) => logs.push({ msg, meta }) };
    const secret = 'mi contraseña secreta es pez';
    const google = async (q) => { const e = new Error(`request failed for ${q}`); e.name = 'TooManyRequestsError'; e.statusCode = 429; throw e; };
    const t = createTranslator({ fetchImpl: libreFetch([], { fail: true }), libreUrl: 'http://x', google, logger });
    assert.equal(await t.translate(secret, { to: 'en', from: 'es' }), null);
    assert.equal(logs.length, 2);
    assert.match(logs[0].msg, /^\[Translate\] libretranslate failed/);
    assert.deepEqual(logs[0].meta, { kind: 'Error', code: null, status: 503, error: 'libretranslate /translate 503', from: 'es', to: 'en' });
    assert.match(logs[1].msg, /^\[Translate\] google translate failed/);
    assert.deepEqual(logs[1].meta, { kind: 'TooManyRequestsError', code: null, status: 429, from: 'es', to: 'en' });
    assert.ok(!JSON.stringify(logs).includes('contraseña'), 'the message text is never logged');
});

test('errorInfo keeps our own error messages and drops anyone else\'s', async () => {
    const { errorInfo } = await import('../core/translate/translator.js');
    assert.deepEqual(errorInfo(new Error('google: no text')), { kind: 'Error', code: null, status: null, error: 'google: no text' });
    const net = new TypeError('fetch failed'); net.cause = { code: 'ECONNREFUSED' };
    assert.deepEqual(errorInfo(net), { kind: 'TypeError', code: 'ECONNREFUSED', status: null });
    assert.deepEqual(errorInfo(new SyntaxError('Unexpected token < in "hola amigo"')), { kind: 'SyntaxError', code: null, status: null });
    assert.deepEqual(errorInfo('boom'), { kind: 'string', code: null, status: null });
});

test('prefer google: Google answers first; when it fails LibreTranslate answers and Google rests 5 minutes', async () => {
    const calls = [];
    let clock = 0, googleUp = true, googleCalls = 0;
    const google = async (q) => { googleCalls++; if (!googleUp) throw new Error('429'); return { text: `G(${q})`, from: 'de' }; };
    const t = createTranslator({ fetchImpl: libreFetch(calls), libreUrl: 'http://x', google, prefer: 'google', now: () => clock, rate: { perMin: 6000, burst: 1000 } });
    assert.equal((await t.translate('Ich hab keinen Bock mehr', { to: 'en', from: 'de' })).engine, 'google');
    assert.equal(calls.length, 0);
    googleUp = false;
    const r = await t.translate('Leck mich', { to: 'en', from: 'de' });
    assert.equal(r.engine, 'libre');
    const before = googleCalls;
    assert.equal((await t.translate('Na ja', { to: 'en', from: 'de' })).engine, 'libre');
    assert.equal(googleCalls, before, 'google is not asked while it rests');
    clock += 5 * 60 * 1000;
    googleUp = true;
    assert.equal((await t.translate('Mal gucken', { to: 'en', from: 'de' })).engine, 'google');
});
