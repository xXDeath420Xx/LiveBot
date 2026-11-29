import './fixtures/test-log-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAiRouter } from '../core/stream-bot/ai-chat/router.js';

/*
 * Wave E model chain (core/stream-bot/ai-chat/router.js): the same free chain as core/twitch-ai.js, in its order (the owner's PC,
 * then server2's 7B on 127.0.0.1:11435), then Gemini only when the caller allows it. Every transport is a fake: no model is called.
 */
delete process.env.TWITCH_AI_OLLAMA_URL;
const { DEFAULT_LOCAL_CHAIN, parseOllamaEndpoints } = await import('../core/twitch-ai.js');
const chain = () => parseOllamaEndpoints(DEFAULT_LOCAL_CHAIN, 'qwen2.5:7b');

function fakes({ fail = [], slow = [], geminiOk = true, geminiReady = true } = {}) {
    const calls = [];
    const ollama = async (ep, p) => {
        calls.push({ to: ep.url, model: ep.model, system: p.system, user: p.user });
        if (slow.includes(ep.url)) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        if (fail.includes(ep.url)) throw new Error('connect ECONNREFUSED');
        return `answer from ${ep.model}`;
    };
    const gemini = async (p) => { calls.push({ to: 'gemini', system: p.system, user: p.user }); if (!geminiOk) throw new Error('HTTP 429'); return 'answer from gemini'; };
    return { calls, ollama, gemini, geminiReady: async () => geminiReady };
}

test('the default chain is the twitch-ai.js one: the PC (11434, qwen) first, then server2 (11435, qwen2.5 7B)', () => {
    const eps = chain();
    assert.deepEqual(eps.map((e) => e.url), ['http://127.0.0.1:11434', 'http://127.0.0.1:11435']);
    assert.match(eps[0].model, /^qwen/);
    assert.equal(eps[1].model, 'qwen2.5:7b');
});

test('the first local model that answers wins; nothing else is asked', async () => {
    const f = fakes();
    const r = createAiRouter({ endpoints: chain(), ...f });
    const a = await r.ask({ system: 's', user: 'u', cloud: true });
    assert.equal(a.ok, true);
    assert.equal(a.provider, 'ollama');
    assert.equal(a.endpoint, 'http://127.0.0.1:11434');
    assert.deepEqual(f.calls.map((c) => c.to), ['http://127.0.0.1:11434'], 'Gemini is not asked when a local model answered');
});

test('fallback: the PC is off, so server2 answers; both off and Gemini allowed, Gemini answers last', async () => {
    const f = fakes({ fail: ['http://127.0.0.1:11434'] });
    const r = createAiRouter({ endpoints: chain(), ...f });
    const a = await r.ask({ system: 's', user: 'u' });
    assert.equal(a.endpoint, 'http://127.0.0.1:11435');
    assert.equal(a.model, 'qwen2.5:7b');
    assert.deepEqual(f.calls.map((c) => c.to), ['http://127.0.0.1:11434', 'http://127.0.0.1:11435']);

    const g = fakes({ fail: ['http://127.0.0.1:11434', 'http://127.0.0.1:11435'] });
    const r2 = createAiRouter({ endpoints: chain(), ...g });
    const b = await r2.ask({ system: 's', user: 'u', cloud: true, cloudPrompt: { system: 'short', user: 'q' } });
    assert.equal(b.provider, 'gemini');
    assert.deepEqual(g.calls.map((c) => c.to), ['http://127.0.0.1:11434', 'http://127.0.0.1:11435', 'gemini'], 'local first, in order, Gemini last');
    assert.equal(g.calls[2].system, 'short', 'Gemini gets the shorter prompt the caller built for it');
    assert.deepEqual(b.tried.map((t) => t.ok), [false, false, true]);
});

test('Gemini is never asked without the caller allowing it, nor when no key is set; then the answer is "none"', async () => {
    const f = fakes({ fail: ['http://127.0.0.1:11434', 'http://127.0.0.1:11435'] });
    const r = createAiRouter({ endpoints: chain(), ...f });
    const a = await r.ask({ system: 's', user: 'u', cloud: false });
    assert.equal(a.ok, false);
    assert.equal(a.provider, null);
    assert.ok(!f.calls.some((c) => c.to === 'gemini'));
    const g = fakes({ fail: ['http://127.0.0.1:11434', 'http://127.0.0.1:11435'], geminiReady: false });
    const b = await createAiRouter({ endpoints: chain(), ...g }).ask({ system: 's', user: 'u', cloud: true });
    assert.equal(b.ok, false);
    assert.ok(!g.calls.some((c) => c.to === 'gemini'), 'no key: not asked');
    const h = fakes({ fail: ['http://127.0.0.1:11434', 'http://127.0.0.1:11435'], geminiOk: false });
    const c = await createAiRouter({ endpoints: chain(), ...h }).ask({ system: 's', user: 'u', cloud: true });
    assert.equal(c.ok, false, 'a Gemini error is a miss, not a throw');
});

test('an unreachable endpoint is skipped for a minute; a slow one (busy GPU) is tried again', async () => {
    let t = 1_000_000;
    const f = fakes({ fail: ['http://127.0.0.1:11434'], slow: [] });
    const r = createAiRouter({ endpoints: chain(), ...f, now: () => t });
    await r.ask({ system: 's', user: 'u' });
    await r.ask({ system: 's', user: 'u' });
    assert.deepEqual(f.calls.map((c) => c.to), ['http://127.0.0.1:11434', 'http://127.0.0.1:11435', 'http://127.0.0.1:11435'], 'the refused one is skipped');
    assert.equal(r.status().local[0].up, false);
    t += 61_000;
    await r.ask({ system: 's', user: 'u' });
    assert.equal(f.calls.at(-2).to, 'http://127.0.0.1:11434', 'tried again after a minute');
    const s = fakes({ slow: ['http://127.0.0.1:11434'] });
    const r2 = createAiRouter({ endpoints: chain(), ...s });
    await r2.ask({ system: 's', user: 'u' });
    await r2.ask({ system: 's', user: 'u' });
    assert.deepEqual(s.calls.map((c) => c.to), ['http://127.0.0.1:11434', 'http://127.0.0.1:11435', 'http://127.0.0.1:11434', 'http://127.0.0.1:11435'], 'a timeout is not "down"');
});
