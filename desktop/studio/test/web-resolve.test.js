'use strict';
/*
 * Voice browser, Task 2: src/main/web-resolve.js, the website lookup chain (nickname, built-in, .com, local AI,
 * first result, search). Fakes only: no DNS, no Ollama, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createWebResolver } = require('../src/main/web-resolve');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ollama = (answer) => async () => ({ ok: true, json: async () => ({ response: answer }) });

function make(over = {}) {
    const calls = { lookup: [], fetch: [], log: [] };
    const known = over.known || [];
    const lookup = over.lookup || (async (h) => { calls.lookup.push(h); return known.includes(h); });
    const fetchImpl = over.fetchImpl ? async (...a) => { calls.fetch.push(a); return over.fetchImpl(...a); } : async (...a) => { calls.fetch.push(a); throw new Error('no fetch expected'); };
    const settings = { sites: [], webGuessAi: true, webAiModel: 'qwen2.5:7b', webFirstResult: true, ...(over.settings || {}) };
    const logger = { warn: (m) => calls.log.push(m), info: (m) => calls.log.push(m), error: (m) => calls.log.push(m) };
    const r = createWebResolver({ lookup, fetchImpl, getSettings: () => settings, isLiveLocked: over.isLiveLocked || (() => false), logger, dnsMs: over.dnsMs ?? 100, aiMs: over.aiMs ?? 200 });
    return { r, calls };
}

test('a nickname beats the .com guess and never looks it up', async () => {
    const { r, calls } = make({ known: ['kumabot.com'], settings: { sites: [{ name: 'kumabot', url: 'https://orsokuma.com' }] } });
    assert.deepEqual(await r.resolve('kumabot'), { ok: true, url: 'https://orsokuma.com', step: 1 });
    assert.deepEqual(calls.lookup, []);
    assert.equal(calls.fetch.length, 0);
});

test('a nickname entry whose url fails is skipped', async () => {
    const { r } = make({ settings: { sites: [{ name: 'bad', url: 'javascript:alert(1)' }, { name: 'bad', url: 'orsokuma.com' }], webGuessAi: false, webFirstResult: false } });
    assert.equal((await r.resolve('bad')).url, 'https://orsokuma.com');
});

test('words said as an address are step 0, before nicknames', async () => {
    const { r, calls } = make({ settings: { sites: [{ name: 'orsokuma dot com', url: 'https://example.org' }] } });
    assert.deepEqual(await r.resolve('orsokuma dot com'), { ok: true, url: 'https://orsokuma.com', step: 0 });
    assert.deepEqual(calls.lookup, []);
});

test('a built-in is step 2 with no lookup and no fetch', async () => {
    const { r, calls } = make();
    const res = await r.resolve('youtube');
    assert.deepEqual(res, { ok: true, url: 'https://www.youtube.com/', step: 2 });
    assert.deepEqual(calls.lookup, []);
    assert.equal(calls.fetch.length, 0);
});

test('a name that resolves as .com is step 3', async () => {
    const { r } = make({ known: ['certifriedmultitool.com'], fetchImpl: ollama('none') });
    assert.deepEqual(await r.resolve('certifried multi tool'), { ok: true, url: 'https://certifriedmultitool.com', step: 3 });
});

test('.com misses and the local AI names a host that resolves: step 4', async () => {
    const { r, calls } = make({ known: ['orsokuma.com'], fetchImpl: ollama('orsokuma.com') });
    assert.deepEqual(await r.resolve('kuma bot'), { ok: true, url: 'https://orsokuma.com', step: 4 });
    const [url, init] = calls.fetch[0];
    assert.equal(url, 'http://127.0.0.1:11434/api/generate');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), {
        model: 'qwen2.5:7b',
        prompt: 'Reply with only the host name of the website a person means when they say: "kuma bot". If unsure, reply: none',
        stream: false, think: false, keep_alive: '30s', options: { temperature: 0 },
    });
});

test('the AI answer is tidied: scheme, www, trailing slash, first line, case', async () => {
    const { r } = make({ known: ['orsokuma.com'], fetchImpl: ollama('  https://www.OrsoKuma.com/\nsecond line') });
    assert.equal((await r.resolve('kuma bot')).step, 4);
});

for (const [label, answer, known] of [
    ['prose', 'The site is orsokuma.com.', ['orsokuma.com']],
    ['two hosts', 'orsokuma.com kumabot.net', ['orsokuma.com', 'kumabot.net']],
    ['an IP address', '127.0.0.1', ['127.0.0.1']],
    ['a host that does not resolve', 'nowhere-at-all.com', []],
    ['none', 'none', []],
]) {
    test(`AI answering ${label} is not step 4; first result instead`, async () => {
        const { r } = make({ known, fetchImpl: ollama(answer) });
        assert.deepEqual(await r.resolve('kuma bot'), { ok: true, url: 'https://duckduckgo.com/?q=%5Ckuma%20bot', step: 5 });
    });
}

test('final fix 16: one trailing dot of the AI answer is dropped ("orsokuma.com.")', async () => {
    const { r } = make({ known: ['orsokuma.com'], fetchImpl: ollama('orsokuma.com.') });
    assert.deepEqual(await r.resolve('kuma bot'), { ok: true, url: 'https://orsokuma.com', step: 4 });
    const two = make({ known: ['orsokuma.com'], fetchImpl: ollama('orsokuma.com..') });
    assert.equal((await two.r.resolve('kuma bot')).step, 5, 'only one dot is dropped');
});

test('an AI that never answers is abandoned within aiMs', async () => {
    let aborted = false;
    const { r } = make({
        aiMs: 150,
        fetchImpl: (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); })),
    });
    const t0 = Date.now();
    const res = await r.resolve('kuma bot');
    assert.equal(res.step, 5);
    assert.ok(Date.now() - t0 < 150 + 200, `took ${Date.now() - t0}ms`);
    assert.equal(aborted, true);
});

test('an unreachable Ollama falls to step 5 and is logged once across two calls', async () => {
    const { r, calls } = make({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
    assert.equal((await r.resolve('kuma bot')).step, 5);
    assert.equal((await r.resolve('other thing')).step, 5);
    assert.equal(calls.log.length, 1);
});

test('the failure log re-arms after a success', async () => {
    let fail = true;
    const { r, calls } = make({ fetchImpl: async () => { if (fail) throw new Error('down'); return { ok: true, json: async () => ({ response: 'none' }) }; } });
    await r.resolve('aaa bbb');
    fail = false;
    await r.resolve('ccc ddd');
    fail = true;
    await r.resolve('eee fff');
    assert.equal(calls.log.length, 2);
});

test('webGuessAi false never calls fetch; webFirstResult false ends at search', async () => {
    const { r, calls } = make({ settings: { webGuessAi: false, webFirstResult: false } });
    assert.deepEqual(await r.resolve('kuma bot'), { ok: true, url: 'https://www.google.com/search?q=kuma%20bot', step: 6 });
    assert.equal(calls.fetch.length, 0);
});

test('the .com lookup and the AI request start together', async () => {
    let releaseLookup;
    let fetchedWhileLookupPending = false;
    let lookupSettled = false;
    const lookup = (h) => new Promise((res) => { if (h === 'kumabot.com') releaseLookup = () => { lookupSettled = true; res(true); }; else res(true); });
    const { r } = make({ lookup, fetchImpl: async () => { fetchedWhileLookupPending = !lookupSettled; return { ok: true, json: async () => ({ response: 'orsokuma.com' }) }; }, dnsMs: 1000, aiMs: 1000 });
    const p = r.resolve('kumabot');
    await wait(30);
    assert.equal(fetchedWhileLookupPending, true);
    releaseLookup();
    assert.equal((await p).step, 3);
});

test('a .com hit abandons the pending AI request', async () => {
    let aborted = false;
    const { r } = make({ known: ['kumabot.com'], aiMs: 1000, fetchImpl: (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); })) });
    assert.equal((await r.resolve('kumabot')).step, 3);
    await wait(10);
    assert.equal(aborted, true);
});

test('a .com hit wins even when the AI answered first', async () => {
    const lookup = async (h) => { if (h === 'kumabot.com') { await wait(40); return true; } return true; };
    const { r } = make({ lookup, fetchImpl: ollama('orsokuma.com') });
    assert.deepEqual(await r.resolve('kumabot'), { ok: true, url: 'https://kumabot.com', step: 3 });
});

test('a slow lookup counts as a miss after dnsMs', async () => {
    const lookup = () => new Promise(() => {});
    const { r } = make({ lookup, dnsMs: 50, settings: { webGuessAi: false } });
    const t0 = Date.now();
    assert.equal((await r.resolve('kumabot')).step, 5);
    assert.ok(Date.now() - t0 < 250);
});

test('a lookup that throws counts as a miss', async () => {
    const { r } = make({ lookup: async () => { throw new Error('boom'); }, settings: { webGuessAi: false } });
    assert.equal((await r.resolve('kumabot')).step, 5);
});

test('live-locked: nickname, address and built-in resolve; unknown names are refused untouched', async () => {
    const { r, calls } = make({ isLiveLocked: () => true, settings: { sites: [{ name: 'kumabot', url: 'https://orsokuma.com' }] } });
    assert.equal((await r.resolve('kumabot')).step, 1);
    assert.equal((await r.resolve('orsokuma dot com')).step, 0);
    assert.equal((await r.resolve('youtube')).step, 2);
    assert.deepEqual(await r.resolve('something unknown'), { ok: false, code: 'live' });
    assert.deepEqual(calls.lookup, []);
    assert.equal(calls.fetch.length, 0);
});

test('final fix 1: an address Whisper wrote with dots is step 0, also while live, with no lookup and no AI', async () => {
    for (const locked of [false, true]) {
        const { r, calls } = make({ isLiveLocked: () => locked, known: ['youtubecom.com', 'orsokumacom.com'] });
        assert.deepEqual(await r.resolve('youtube com'), { ok: true, url: 'https://youtube.com', step: 0 }, `live ${locked}`);
        assert.deepEqual(await r.resolve('orsokuma com'), { ok: true, url: 'https://orsokuma.com', step: 0 });
        assert.deepEqual(await r.resolve('bbc co uk'), { ok: true, url: 'https://bbc.co.uk', step: 0 });
        assert.deepEqual(await r.resolve('www orsokuma com'), { ok: true, url: 'https://orsokuma.com', step: 0 });
        assert.deepEqual(await r.resolve('https orsokuma com'), { ok: true, url: 'https://orsokuma.com', step: 0 });
        assert.deepEqual(calls.lookup, [], 'never youtubecom.com');
        assert.equal(calls.fetch.length, 0);
    }
});

test('final fix 1: a built-in or a nickname still wins where it did ("go to youtube" unchanged)', async () => {
    const { r, calls } = make({ settings: { sites: [{ name: 'cbc ca', url: 'https://www.cbc.ca/news' }, { name: 'kumabot', url: 'orsokuma.com' }] } });
    assert.deepEqual(await r.resolve('youtube'), { ok: true, url: 'https://www.youtube.com/', step: 2 });
    assert.deepEqual(await r.resolve('kumabot'), { ok: true, url: 'https://orsokuma.com', step: 1 });
    assert.deepEqual(await r.resolve('cbc ca'), { ok: true, url: 'https://www.cbc.ca/news', step: 1 }, 'a nickname that ends like an address');
    assert.deepEqual(calls.lookup, []);
});

test('empty, blank, non-string and over-long words are bad_params', async () => {
    const { r } = make();
    for (const w of ['', '   ', null, undefined, 42, 'one two three four five six seven']) assert.deepEqual(await r.resolve(w), { ok: false, code: 'bad_params' }, String(w));
    assert.notDeepEqual(await r.resolve('a b c d e f'), { ok: false, code: 'bad_params' });
});

test('aiModels lists installed names and is [] on any failure', async () => {
    const { r, calls } = make({ fetchImpl: async () => ({ ok: true, json: async () => ({ models: [{ name: 'qwen2.5:7b' }, { name: 'llama3:8b' }, {}] }) }) });
    assert.deepEqual(await r.aiModels(), ['qwen2.5:7b', 'llama3:8b']);
    assert.equal(calls.fetch[0][0], 'http://127.0.0.1:11434/api/tags');
    assert.deepEqual(await make({ fetchImpl: async () => { throw new Error('down'); } }).r.aiModels(), []);
    assert.deepEqual(await make({ fetchImpl: async () => ({ ok: false, json: async () => ({}) }) }).r.aiModels(), []);
    assert.deepEqual(await make({ fetchImpl: async () => ({ ok: true, json: async () => ({ nope: 1 }) }) }).r.aiModels(), []);
});

test('final fix 12: aiModels gives up after aiMs even when the answer body never arrives, and aborts the request', async () => {
    let signal = null;
    const { r } = make({ aiMs: 80, fetchImpl: async (url, init) => { signal = init && init.signal; return { ok: true, json: () => new Promise(() => {}) }; } });
    const t0 = Date.now();
    assert.deepEqual(await r.aiModels(), []);
    assert.ok(Date.now() - t0 < 80 + 200, `took ${Date.now() - t0}ms`);
    assert.ok(signal, 'the request carries an abort signal');
    assert.equal(signal.aborted, true, 'aborted on the timeout');
    // an answer in time is not aborted
    let s2 = null;
    const ok = make({ aiMs: 500, fetchImpl: async (url, init) => { s2 = init.signal; return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:7b' }] }) }; } });
    assert.deepEqual(await ok.r.aiModels(), ['qwen2.5:7b']);
    assert.equal(s2.aborted, false);
});

test('a throwing getSettings does not throw out of resolve', async () => {
    const r = createWebResolver({ lookup: async () => false, fetchImpl: async () => { throw new Error('x'); }, getSettings: () => { throw new Error('bad'); }, isLiveLocked: () => false, dnsMs: 20, aiMs: 20 });
    const res = await r.resolve('kuma bot');
    assert.equal(res.ok, true);
});
