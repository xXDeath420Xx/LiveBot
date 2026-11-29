/*
 * Wave E: the model chain for AI chat replies and the chat guard. The same free chain core/twitch-ai.js uses:
 *
 *   1. the local Ollama models in DEFAULT_LOCAL_CHAIN order: the owner's PC (127.0.0.1:11434, qwen) first, then server2's 7B
 *      through its tunnel (127.0.0.1:11435). Both are the owner's own hardware: nothing is billed and nothing leaves it.
 *   2. Google Gemini through utils/gemini-client.js (the free key first; the paid key only on a quota error and under its
 *      monthly cap), and ONLY when the caller says so: the streamer ticked "Allow Gemini" for replies. The guard never asks
 *      for it. Gemini gets the shorter prompt the caller builds for it (cloudPrompt), with names stripped.
 *
 *   createAiRouter({ endpoints, ollama, gemini, geminiReady, now, downMs })
 *     .ask({ system, user, cloud, cloudPrompt, json, maxTokens, temperature, feature, timeoutMs })
 *        → { ok, text, provider: 'ollama'|'gemini'|null, model, endpoint, tried: [{ provider, model, endpoint, ok, error }] }
 *     .status() → { local: [{ url, model, up, lastError, lastOkAt, lastMs }], gemini: boolean }
 *   ollamaChat(ep, body, { timeoutMs })   the default local call (POST /api/chat, think off, num_ctx 8192 like twitch-ai.js)
 *   geminiChat({ system, user, ... })      the default Gemini call (geminiGenerate, thinking off for 2.5 Flash)
 * Tested in tests/wave-e-router.test.js with fake transports (routing order and fallback).
 */

export const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
const DOWN_MS = 60_000;

/** The default local call. One num_ctx for every caller so a model is never reloaded for another size. */
export async function ollamaChat(ep, { system, user, json = false, maxTokens = 160, temperature = 0.5 }, { timeoutMs = 20_000, fetchImpl = (...a) => fetch(...a) } = {}) {
    const body = {
        model: ep.model, stream: false, think: false, ...(json ? { format: 'json' } : {}),
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        options: { temperature, num_predict: maxTokens, num_ctx: 8192 },
    };
    const res = await fetchImpl(`${ep.url}/api/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    return String(j?.message?.content ?? '');
}

/** The default Gemini call, through the shared client (free key first, paid key capped). */
export async function geminiChat({ system, user, json = false, maxTokens = 160, temperature = 0.5, feature = 'stream_ai_reply', timeoutMs = 10_000 }) {
    const g = await import('../../../utils/gemini-client.js');
    if (!g.geminiConfigured()) throw new Error('no Gemini key on this server');
    const body = {
        system_instruction: { parts: [{ text: system }] },
        contents: [{ role: 'user', parts: [{ text: user }] }],
        generationConfig: {
            temperature, maxOutputTokens: maxTokens, ...(json ? { responseMimeType: 'application/json' } : {}),
            ...(/2\.5-flash/i.test(GEMINI_MODEL) ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
        },
    };
    const { json: out } = await g.geminiGenerate({ model: GEMINI_MODEL, body, feature, timeoutMs });
    if (out?.promptFeedback?.blockReason) throw new Error(`blocked: ${out.promptFeedback.blockReason}`);
    const cand = out?.candidates?.[0];
    if (!cand || ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION'].includes(cand.finishReason)) throw new Error(`blocked: ${cand?.finishReason || 'empty'}`);
    return (cand.content?.parts || []).map((p) => (typeof p.text === 'string' && !p.thought ? p.text : '')).join('');
}

export async function geminiReadyDefault() {
    try { return (await import('../../../utils/gemini-client.js')).geminiConfigured(); } catch { return false; }
}

/**
 * @param {object} o
 * @param {Array<{url:string, model:string}>} o.endpoints   local endpoints in order (parseOllamaEndpoints(DEFAULT_LOCAL_CHAIN))
 * @param {Function} [o.ollama]   (ep, prompt, { timeoutMs }) → text      (tests pass a fake)
 * @param {Function} [o.gemini]   (prompt) → text
 * @param {Function} [o.geminiReady]  () → boolean | Promise<boolean>
 */
export function createAiRouter({ endpoints = [], ollama = ollamaChat, gemini = geminiChat, geminiReady = geminiReadyDefault, now = () => Date.now(), downMs = DOWN_MS, logger = null } = {}) {
    const health = new Map();   // url -> { downUntil, lastError, lastOkAt, lastMs }
    const isDown = (url) => (health.get(url)?.downUntil || 0) > now();
    const markUp = (url, ms) => health.set(url, { ...(health.get(url) || {}), downUntil: 0, lastOkAt: now(), lastMs: ms, lastError: null });
    const markDown = (url, err, hard) => health.set(url, { ...(health.get(url) || {}), downUntil: hard ? now() + downMs : 0, lastError: String(err?.message || err).slice(0, 160) });

    async function ask({ system, user, cloud = false, cloudPrompt = null, json = false, maxTokens = 160, temperature = 0.5, feature = 'stream_ai_reply', timeoutMs = 20_000 } = {}) {
        const tried = [];
        for (const ep of endpoints) {
            if (isDown(ep.url)) { tried.push({ provider: 'ollama', model: ep.model, endpoint: ep.url, ok: false, error: 'skipped: did not answer a moment ago' }); continue; }
            const t0 = now();
            try {
                const text = String(await ollama(ep, { system, user, json, maxTokens, temperature }, { timeoutMs }) || '').trim();
                markUp(ep.url, now() - t0);
                if (text) {
                    tried.push({ provider: 'ollama', model: ep.model, endpoint: ep.url, ok: true });
                    return { ok: true, text, provider: 'ollama', model: ep.model, endpoint: ep.url, tried };
                }
                tried.push({ provider: 'ollama', model: ep.model, endpoint: ep.url, ok: false, error: 'empty answer' });
            } catch (err) {
                // An unreachable endpoint is skipped for a minute; a slow one (busy GPU) is not "down".
                const slow = err?.name === 'TimeoutError' || err?.name === 'AbortError' || /HTTP 4\d\d/.test(String(err?.message));
                markDown(ep.url, err, !slow);
                tried.push({ provider: 'ollama', model: ep.model, endpoint: ep.url, ok: false, error: String(err?.message || err).slice(0, 120) });
            }
        }
        if (cloud && await geminiReady()) {
            const p = cloudPrompt || { system, user };
            const t0 = now();
            try {
                const text = String(await gemini({ ...p, json, maxTokens, temperature, feature }) || '').trim();
                markUp('gemini', now() - t0);
                tried.push({ provider: 'gemini', model: GEMINI_MODEL, endpoint: 'gemini', ok: !!text, ...(text ? {} : { error: 'empty answer' }) });
                if (text) return { ok: true, text, provider: 'gemini', model: GEMINI_MODEL, endpoint: 'gemini', tried };
            } catch (err) {
                markDown('gemini', err, false);
                tried.push({ provider: 'gemini', model: GEMINI_MODEL, endpoint: 'gemini', ok: false, error: String(err?.message || err).slice(0, 120) });
            }
        }
        try { logger?.debug?.('[StreamBotAI] no model answered', { feature, tried: tried.map((t) => `${t.endpoint}:${t.error || 'ok'}`) }); } catch { /* ignore */ }
        return { ok: false, text: '', provider: null, model: null, endpoint: null, tried };
    }

    function status() {
        return {
            local: endpoints.map((ep) => {
                const h = health.get(ep.url) || {};
                return { url: ep.url, model: ep.model, up: !isDown(ep.url) && !h.lastError, lastError: h.lastError || null, lastOkAt: h.lastOkAt ? new Date(h.lastOkAt).toISOString() : null, lastMs: h.lastMs ?? null };
            }),
        };
    }
    return { ask, status, endpoints };
}

export default { createAiRouter, ollamaChat, geminiChat, GEMINI_MODEL };
