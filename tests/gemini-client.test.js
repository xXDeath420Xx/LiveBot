// utils/gemini-client.js: free key first, the paid key only on quota/capacity errors, a monthly cap on the paid key.
// DB-free: a fake fetch, fixed keys and an in-memory spend store.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createGeminiClient, classifyGeminiFailure, estimateCostUsd, priceFor, keysFromEnv, geminiModel, geminiText, GEMINI_PRICES,
} from '../utils/gemini-client.js';

const FREE = 'free-key-000';
const PAID = 'paid-key-111';
const OK = (text = 'hello', usage = { promptTokenCount: 1_000_000, candidatesTokenCount: 100_000 }) => ({
    status: 200, json: { candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: usage, modelVersion: 'gemini-2.5-flash' },
});
const ERR = (status, gstatus, message = 'nope') => ({ status, json: { error: { code: status, status: gstatus, message } } });

/** script: key -> array of responses (taken in order) or a function (call) -> response */
function harness(script, { capUsd = 20, month = '2026-11-22T10:00:00Z', keys = { free: [{ label: 'GOOGLE_AI_KEY', key: FREE }], paid: [{ label: 'GOOGLE_API_KEY', key: PAID }] } } = {}) {
    const calls = [];
    const rows = new Map();
    const notices = [];
    let nowIso = month;
    const store = {
        async get(m) { const r = rows.get(m) || { spendUsd: 0, capReachedAt: null }; return { ...r }; },
        async add(m, usd) { const r = rows.get(m) || { spendUsd: 0, capReachedAt: null }; r.spendUsd += usd; rows.set(m, r); },
        async markCapReached(m) { const r = rows.get(m) || { spendUsd: 0, capReachedAt: null }; rows.set(m, r); if (r.capReachedAt) return false; r.capReachedAt = nowIso; return true; },
    };
    const fetchImpl = async (url, init) => {
        const key = init.headers['x-goog-api-key'];
        const model = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
        calls.push({ key, model, body: JSON.parse(init.body) });
        const s = script[key];
        const r = typeof s === 'function' ? s({ model }) : (s?.shift() ?? ERR(500, 'INTERNAL', 'script ran out'));
        if (r instanceof Error) throw r;
        return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.json };
    };
    const client = createGeminiClient({
        fetchImpl, keys: () => keys, store, capUsd: () => capUsd, now: () => new Date(nowIso),
        notifyCapReached: async (n) => { notices.push(n); },
    });
    return { client, calls, rows, notices, setNow: (iso) => { nowIso = iso; } };
}

const body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

test('free key succeeds: the paid key is never called and nothing is spent', async () => {
    const h = harness({ [FREE]: [OK('from free')], [PAID]: [OK('from paid')] });
    const r = await h.client.generate({ model: 'gemini-2.5-flash', body });
    assert.equal(r.tier, 'free');
    assert.equal(r.keyLabel, 'GOOGLE_AI_KEY');
    assert.equal(geminiText(r.json), 'from free');
    assert.equal(r.costUsd, 0);
    assert.deepEqual(h.calls.map(c => c.key), [FREE]);
    assert.equal(h.rows.size, 0);
});

test('free key 429 RESOURCE_EXHAUSTED: the paid key answers and its cost is recorded', async () => {
    const h = harness({ [FREE]: [ERR(429, 'RESOURCE_EXHAUSTED', 'quota')], [PAID]: [OK('from paid')] });
    const r = await h.client.generate({ model: 'gemini-2.5-flash', body });
    assert.equal(r.tier, 'paid');
    assert.equal(geminiText(r.json), 'from paid');
    assert.deepEqual(h.calls.map(c => c.key), [FREE, PAID]);
    // 1M input x $0.30 + 100k output x $2.50 = $0.55
    assert.ok(Math.abs(r.costUsd - 0.55) < 1e-9, `cost ${r.costUsd}`);
    assert.ok(Math.abs(h.rows.get('2026-11').spendUsd - 0.55) < 1e-9);
    assert.deepEqual(h.calls[1].body, body, 'the same request goes to the paid key');
});

test('free key 503 overloaded also moves to the paid key', async () => {
    const h = harness({ [FREE]: [ERR(503, 'UNAVAILABLE', 'The model is overloaded')], [PAID]: [OK()] });
    const r = await h.client.generate({ model: 'gemini-2.5-flash', body });
    assert.equal(r.tier, 'paid');
});

test('free key 400: the error is thrown and the paid key is not used', async () => {
    const h = harness({ [FREE]: [ERR(400, 'INVALID_ARGUMENT', 'bad schema')], [PAID]: [OK()] });
    await assert.rejects(h.client.generate({ model: 'gemini-2.5-flash', body }), (e) => {
        assert.equal(e.status, 400);
        assert.equal(e.reason, 'request');
        assert.match(e.message, /HTTP 400 INVALID_ARGUMENT/);
        return true;
    });
    assert.deepEqual(h.calls.map(c => c.key), [FREE]);
});

test('auth errors, safety blocks and timeouts on the free key never reach the paid key', async () => {
    const h1 = harness({ [FREE]: [ERR(403, 'PERMISSION_DENIED')], [PAID]: [OK()] });
    await assert.rejects(h1.client.generate({ model: 'gemini-2.5-flash', body }), { status: 403, reason: 'key' });
    assert.deepEqual(h1.calls.map(c => c.key), [FREE]);

    const blocked = { status: 200, json: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: { promptTokenCount: 10 } } };
    const h2 = harness({ [FREE]: [blocked], [PAID]: [OK()] });
    const r = await h2.client.generate({ model: 'gemini-2.5-flash', body });
    assert.equal(r.tier, 'free');
    assert.equal(r.json.promptFeedback.blockReason, 'PROHIBITED_CONTENT');
    assert.deepEqual(h2.calls.map(c => c.key), [FREE]);

    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const h3 = harness({ [FREE]: [timeout], [PAID]: [OK()] });
    await assert.rejects(h3.client.generate({ model: 'gemini-2.5-flash', body }), { reason: 'network' });
    assert.deepEqual(h3.calls.map(c => c.key), [FREE]);
});

test('cap reached: the paid key is skipped and the free key\'s own 429 is thrown; one notice per month', async () => {
    const freeErr = () => ERR(429, 'RESOURCE_EXHAUSTED', 'free quota');
    const h = harness({ [FREE]: () => freeErr(), [PAID]: () => OK() }, { capUsd: 1 });
    // Spend $0.55 twice -> $1.10, over the $1 cap after the second paid call.
    assert.equal((await h.client.generate({ model: 'gemini-2.5-flash', body })).tier, 'paid');
    assert.equal((await h.client.generate({ model: 'gemini-2.5-flash', body })).tier, 'paid');
    assert.equal(h.notices.length, 1, 'the crossing is reported once');
    assert.equal(h.notices[0].month, '2026-11');

    const before = h.calls.length;
    await assert.rejects(h.client.generate({ model: 'gemini-2.5-flash', body }), (e) => {
        assert.equal(e.status, 429);
        assert.equal(e.tier, 'free', 'the error is the free key\'s');
        assert.match(e.message, /free quota/);
        return true;
    });
    assert.deepEqual(h.calls.slice(before).map(c => c.key), [FREE], 'paid key not called at the cap');
    await assert.rejects(h.client.generate({ model: 'gemini-2.5-flash', body }), { status: 429 });
    assert.equal(h.notices.length, 1, 'no second notice in the same month');
    assert.equal(h.client.status().capped, true);
});

test('a month already at the cap before the call: skipped, and the notice is still sent once', async () => {
    const h = harness({ [FREE]: () => ERR(429, 'RESOURCE_EXHAUSTED'), [PAID]: () => OK() }, { capUsd: 20 });
    h.rows.set('2026-11', { spendUsd: 20, capReachedAt: null });
    await assert.rejects(h.client.generate({ model: 'gemini-2.5-flash', body }), { status: 429, tier: 'free' });
    assert.deepEqual(h.calls.map(c => c.key), [FREE]);
    assert.equal(h.notices.length, 1);
});

test('month rolls over (UTC): the paid key is usable again', async () => {
    const h = harness({ [FREE]: () => ERR(429, 'RESOURCE_EXHAUSTED'), [PAID]: () => OK() }, { capUsd: 20, month: '2026-11-30T23:59:59Z' });
    h.rows.set('2026-11', { spendUsd: 25, capReachedAt: '2026-11-29T00:00:00Z' });
    await assert.rejects(h.client.generate({ model: 'gemini-2.5-flash', body }), { status: 429 });
    h.setNow('2026-12-01T00:00:01Z');
    const r = await h.client.generate({ model: 'gemini-2.5-flash', body });
    assert.equal(r.tier, 'paid');
    assert.ok(h.rows.get('2026-12').spendUsd > 0, 'December has its own row');
    assert.equal(h.rows.get('2026-11').spendUsd, 25, 'November is untouched');
    assert.equal(h.notices.length, 0, 'November had already been reported');
});

test('a spend store that cannot be read keeps the paid key off (fail closed)', async () => {
    const h = harness({ [FREE]: [ERR(429, 'RESOURCE_EXHAUSTED')], [PAID]: [OK()] });
    const broken = createGeminiClient({
        fetchImpl: async (url, init) => { const r = init.headers['x-goog-api-key'] === FREE ? ERR(429, 'RESOURCE_EXHAUSTED') : OK(); return { ok: r.status === 200, status: r.status, json: async () => r.json }; },
        keys: () => ({ free: [{ label: 'F', key: FREE }], paid: [{ label: 'P', key: PAID }] }),
        store: { get: async () => { throw new Error("Table 'gemini_paid_spend' doesn't exist"); }, add: async () => {}, markCapReached: async () => false },
        notifyCapReached: async () => {},
    });
    await assert.rejects(broken.generate({ model: 'gemini-2.5-flash', body }), { status: 429 });
    assert.ok(h);
});

test('several models: free key on each first, then only the quota-limited ones on the paid key', async () => {
    const h = harness({
        [FREE]: ({ model }) => (model === 'm-a' ? ERR(404, 'NOT_FOUND') : ERR(429, 'RESOURCE_EXHAUSTED')),
        [PAID]: () => OK('img'),
    });
    const r = await h.client.generate({ models: ['m-a', 'm-b'], body });
    assert.equal(r.tier, 'paid');
    assert.equal(r.model, 'm-b');
    assert.deepEqual(h.calls.map(c => `${c.key === FREE ? 'free' : 'paid'}:${c.model}`), ['free:m-a', 'free:m-b', 'paid:m-b']);
});

test('accept(): a 200 that is rejected moves to the next model, never to the paid key', async () => {
    const h = harness({ [FREE]: [OK('no image here'), OK('still none')], [PAID]: [OK()] });
    const r = await h.client.generate({ models: ['m-a', 'm-b'], body, accept: () => false });
    assert.equal(r.accepted, false);
    assert.equal(r.tier, 'free');
    assert.deepEqual(h.calls.map(c => c.key), [FREE, FREE]);
});

test('classifyGeminiFailure', () => {
    assert.equal(classifyGeminiFailure(429, null), 'quota');
    assert.equal(classifyGeminiFailure(400, { error: { status: 'RESOURCE_EXHAUSTED' } }), 'quota');
    assert.equal(classifyGeminiFailure(503, null), 'quota');
    assert.equal(classifyGeminiFailure(400, { error: { status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }), 'key');
    assert.equal(classifyGeminiFailure(403, null), 'key');
    assert.equal(classifyGeminiFailure(400, { error: { status: 'INVALID_ARGUMENT' } }), 'request');
    assert.equal(classifyGeminiFailure(500, null), 'request');
});

test('prices: one table, dated changes, images, thinking, grounding, unknown models', () => {
    assert.equal(GEMINI_PRICES.checked, '2026-11-22');
    assert.equal(priceFor('gemini-2.5-flash').input, 0.30);
    assert.equal(priceFor('models/gemini-2.5-flash-001').output, 2.50, 'version suffix');
    assert.equal(priceFor('gemini-3.8-flash', new Date('2026-12-15')).input, 0.75);
    assert.equal(priceFor('gemini-3.8-flash', new Date('2027-01-01')).input, 1.50);
    assert.equal(priceFor('gemini-9-ultra'), null);

    const thinking = estimateCostUsd('gemini-2.5-flash', { promptTokenCount: 0, candidatesTokenCount: 0, thoughtsTokenCount: 1_000_000 });
    assert.ok(Math.abs(thinking.usd - 2.50) < 1e-9, 'thinking billed as output');
    // One 1024px image from 2.5 Flash Image: 1290 image tokens x $30/1M = $0.0387 (Google lists $0.039 per image).
    const img = estimateCostUsd('gemini-2.5-flash-image', { promptTokenCount: 0, candidatesTokenCount: 1290, candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: 1290 }] });
    assert.ok(Math.abs(img.usd - 0.0387) < 1e-9, `image ${img.usd}`);
    const pro = estimateCostUsd('gemini-2.5-pro', { promptTokenCount: 300_000, candidatesTokenCount: 0 });
    assert.ok(Math.abs(pro.usd - 0.75) < 1e-9, 'long-context input rate');
    const grounded = estimateCostUsd('gemini-2.5-flash', {}, { grounded: true });
    assert.ok(Math.abs(grounded.usd - 0.035) < 1e-9);
    const unknown = estimateCostUsd('gemini-9-ultra', { promptTokenCount: 1_000_000 });
    assert.equal(unknown.known, false);
    assert.equal(unknown.usd, GEMINI_PRICES.unknown.input);
});

test('keysFromEnv: GOOGLE_AI_KEY is free; GOOGLE_AI_KEY_2 counts as paid unless GEMINI_KEY2_TIER=free', () => {
    const env = { GOOGLE_AI_KEY: 'a', GOOGLE_AI_KEY_2: 'b', GOOGLE_API_KEY: 'c' };
    assert.deepEqual(keysFromEnv(env), {
        free: [{ label: 'GOOGLE_AI_KEY', key: 'a' }],
        paid: [{ label: 'GOOGLE_AI_KEY_2', key: 'b' }, { label: 'GOOGLE_API_KEY', key: 'c' }],
    });
    const k2 = keysFromEnv({ ...env, GEMINI_KEY2_TIER: 'free' });
    assert.deepEqual(k2.free.map(k => k.label), ['GOOGLE_AI_KEY', 'GOOGLE_AI_KEY_2']);
    assert.deepEqual(k2.paid.map(k => k.label), ['GOOGLE_API_KEY']);
});

test('geminiModel(): SDK-like generateContent, text(), functionCalls() and chat history', async () => {
    const seen = [];
    const generate = async (o) => {
        seen.push(o);
        const n = seen.length;
        return { json: { candidates: [{ content: { role: 'model', parts: n === 1 ? [{ functionCall: { name: 'f', args: { q: 1 } } }] : [{ text: 'done' }, { text: 'hidden', thought: true }] }, finishReason: 'STOP' }] }, model: o.model, tier: 'free' };
    };
    const m = geminiModel({ model: 'gemini-2.5-flash', systemInstruction: 'be brief', tools: [{ functionDeclarations: [] }] }, { feature: 't', generate });
    const chat = m.startChat({ history: [{ role: 'user', parts: [{ text: 'old' }] }, { role: 'model', parts: [{ text: 'old answer' }] }] });
    const r1 = await chat.sendMessage('hi');
    assert.deepEqual(r1.response.functionCalls(), [{ name: 'f', args: { q: 1 } }]);
    const r2 = await chat.sendMessage([{ functionResponse: { name: 'f', response: { ok: true } } }]);
    assert.equal(r2.response.text(), 'done');
    assert.equal(r2.response.functionCalls(), undefined);
    assert.deepEqual(seen[0].body.systemInstruction, { parts: [{ text: 'be brief' }] });
    assert.equal(seen[1].body.contents.length, 5, 'history + user + model call + function response');
    assert.equal(seen[1].body.contents[3].role, 'model');

    const blocked = geminiModel({ model: 'x' }, { generate: async () => ({ json: { candidates: [{ finishReason: 'SAFETY' }] } }) });
    const r3 = await blocked.generateContent(['a', { inlineData: { data: 'QQ==', mimeType: 'image/png' } }]);
    assert.throws(() => r3.response.text(), /blocked: SAFETY/);
});
