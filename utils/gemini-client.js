/**
 * The one way CertiFried calls Google Gemini (generativelanguage.googleapis.com, generateContent).
 *
 * Keys (2026-11-22, gemini-scenes-report.md):
 *   GOOGLE_AI_KEY    free-tier project. Always tried first.
 *   GOOGLE_API_KEY   billed (Tier 2) project. Used only when the free key fails with a quota, rate-limit or
 *                    capacity error (HTTP 429 / RESOURCE_EXHAUSTED, HTTP 503 overloaded / UNAVAILABLE).
 *                    A 400, a safety block (that is a 200 with a block reason), an auth error (401/403), a
 *                    timeout or a network error never moves a request to the paid key.
 *   GOOGLE_AI_KEY_2  tier unknown, so it is treated as paid: it is tried after the free key and before
 *                    GOOGLE_API_KEY, and its spend counts toward the same cap. GEMINI_KEY2_TIER=free moves it
 *                    into the free group (tried right after GOOGLE_AI_KEY, never capped).
 *
 * Budget: the paid keys may spend at most GEMINI_PAID_MONTHLY_CAP_USD (default $20) per calendar month (UTC).
 * The cost of each paid response is estimated from its usageMetadata and GEMINI_PRICES below and added to the
 * month's row in gemini_paid_spend (migration 502). At or above the cap the paid keys are skipped until the month
 * rolls over, and the request fails with the free key's own quota error, exactly as if there were no paid key.
 * The first process to see the cap reached in a month logs "[GeminiBudget] cap reached" (Loki alert
 * GeminiPaidCapReached) and posts system.aiBudgetReached through logFeatureEvent in the #server-alerts guild.
 * The month-to-date spend is in the "[PerfMetrics] minute" line as gemini_paid_usd (Grafana: "Logs: Gemini keys
 * and paid budget").
 *
 * API:
 *   geminiGenerate({ model | models, body, feature, timeoutMs, signal, accept }) -> { json, model, tier, keyLabel,
 *       costUsd, accepted }         throws GeminiError (err.reason: quota | key | request | network)
 *   geminiText(json)                text of the first candidate (thought parts left out)
 *   geminiModel(params, opts)       an @google/generative-ai-like object: generateContent(), startChat().sendMessage()
 *   geminiConfigured()              any Gemini key set
 *   geminiBudgetStatus()            { month, spendUsd, capUsd, capped }
 * Tests build their own client with createGeminiClient({ fetchImpl, keys, store, ... }).
 */
import logger from './logger.js';

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models';
const LOG = '[Gemini]';

/**
 * Paid tier, Standard (not Batch / Flex / Priority) prices in USD per 1M tokens, from
 * https://ai.google.dev/gemini-api/docs/pricing (served at aistudio.google.com/docs/pricing), read 2026-11-22.
 * `from` entries are dated price changes (UTC). Output prices include thinking tokens. Image output tokens are billed
 * at `imageOutput`. Long-context rates (`*Long`) apply when the prompt is over 200k tokens.
 * Google's deprecation notes on that page: from 2026-12-01 gemini-2.5-flash requests route to (and bill as)
 * gemini-3.5-flash-lite, gemini-2.5-pro requests to gemini-3.8-flash. The response's modelVersion is priced first,
 * so a routed request is billed at the model that answered; when it is not reported, the requested model's price is
 * used (2.5 Pro is the dearer of the pair, so that over- rather than under-counts).
 */
export const GEMINI_PRICES = Object.freeze({
    checked: '2026-11-22',
    source: 'https://ai.google.dev/gemini-api/docs/pricing (paid tier, Standard)',
    models: {
        'gemini-2.5-flash':       [{ input: 0.30, audioInput: 1.00, output: 2.50 }],
        'gemini-2.5-flash-lite':  [{ input: 0.10, audioInput: 0.30, output: 0.40 }],
        'gemini-2.5-pro':         [{ input: 1.25, inputLong: 2.50, output: 10.00, outputLong: 15.00 }],
        'gemini-2.5-flash-image': [{ input: 0.30, output: 2.50, imageOutput: 30.00 }],
        'gemini-3.1-flash-image': [{ input: 0.50, output: 3.00, imageOutput: 60.00 }],
        'gemini-3-flash-preview': [{ input: 0.50, audioInput: 1.00, output: 3.00 }],
        'gemini-3.1-pro-preview': [{ input: 2.00, inputLong: 4.00, output: 12.00, outputLong: 18.00 }],
        'gemini-3.5-flash-lite':  [{ input: 0.30, output: 2.50 }],
        'gemini-3.8-flash':       [{ input: 0.75, output: 3.75 }, { from: '2027-01-01', input: 1.50, output: 7.50 }],
    },
    // A model not listed above (a new GEMINI_MODEL, a renamed version): priced high on purpose, and logged once.
    unknown: { input: 2.00, output: 12.00, imageOutput: 60.00 },
    // Grounding with Google Search, USD per grounded request. 2.5 models: $35 / 1,000 grounded prompts after
    // 1,500 free per day; Gemini 3 and newer: $14 / 1,000 search queries after 5,000 free per month. The free
    // allowances are not tracked here, so every grounded paid request is charged (over- rather than under-counts).
    grounding: { gemini25: 0.035, gemini3PerQuery: 0.014 },
});

const LONG_PROMPT_TOKENS = 200_000;

/** The price row for a model at a moment (null when the model is not listed). Version suffixes are matched too. */
export function priceFor(model, at = new Date()) {
    const name = String(model || '').replace(/^models\//, '').trim();
    let rows = GEMINI_PRICES.models[name];
    if (!rows) {
        // "gemini-2.5-flash-001", "gemini-2.5-flash-preview-09-2025" -> the longest listed prefix.
        const key = Object.keys(GEMINI_PRICES.models).filter(k => name.startsWith(`${k}-`)).sort((a, b) => b.length - a.length)[0];
        rows = key ? GEMINI_PRICES.models[key] : null;
    }
    if (!rows) return null;
    const day = new Date(at).toISOString().slice(0, 10);
    let row = rows[0];
    for (const r of rows) if (!r.from || r.from <= day) row = r;
    return row;
}

const tokensBy = (details, modality) => (Array.isArray(details) ? details : [])
    .filter(d => String(d?.modality || '').toUpperCase() === modality)
    .reduce((n, d) => n + (Number(d.tokenCount) || 0), 0);

/**
 * Estimated USD cost of one response.
 * @param {string} model     the model that answered (modelVersion) or was asked
 * @param {object} usage     the response's usageMetadata
 * @param {{ grounded?: boolean, searchQueries?: number, at?: Date }} [opts]
 * @returns {{ usd: number, known: boolean }}
 */
export function estimateCostUsd(model, usage, { grounded = false, searchQueries = 0, at = new Date() } = {}) {
    const known = priceFor(model, at);
    const p = known || GEMINI_PRICES.unknown;
    const u = usage || {};
    const prompt = (Number(u.promptTokenCount) || 0) + (Number(u.toolUsePromptTokenCount) || 0);
    const long = prompt > LONG_PROMPT_TOKENS;
    const audioIn = Math.min(prompt, tokensBy(u.promptTokensDetails, 'AUDIO'));
    const inRate = (long && p.inputLong) || p.input;
    let usd = ((prompt - audioIn) * inRate + audioIn * (p.audioInput || inRate)) / 1e6;

    const candidates = Number(u.candidatesTokenCount) || 0;
    const imageOut = Math.min(candidates, tokensBy(u.candidatesTokensDetails, 'IMAGE'));
    const outRate = (long && p.outputLong) || p.output;
    const thoughts = Number(u.thoughtsTokenCount) || 0;
    usd += ((candidates - imageOut + thoughts) * outRate + imageOut * (p.imageOutput || outRate)) / 1e6;

    if (grounded) {
        const g3 = /^gemini-([3-9]|\d\d)/.test(String(model).replace(/^models\//, ''));
        usd += g3 ? Math.max(1, Number(searchQueries) || 0) * GEMINI_PRICES.grounding.gemini3PerQuery : GEMINI_PRICES.grounding.gemini25;
    }
    return { usd, known: !!known };
}

/** Did the request body ask for Google Search grounding? */
const isGrounded = (body) => (Array.isArray(body?.tools) ? body.tools : [])
    .some(t => t && (t.google_search || t.googleSearch || t.google_search_retrieval || t.googleSearchRetrieval));

/**
 * What a failed call means for the next key.
 *   quota   429 / RESOURCE_EXHAUSTED, or 503 / UNAVAILABLE (model overloaded): another key may still work
 *   key     401 / 403 / UNAUTHENTICATED / PERMISSION_DENIED, or "API key not valid": this key is the problem
 *   request anything else (400 INVALID_ARGUMENT, 404, 500, ...): the request itself; no other key would help
 */
export function classifyGeminiFailure(status, json) {
    const s = Number(status) || 0;
    const g = String(json?.error?.status || '').toUpperCase();
    const reasons = (json?.error?.details || []).map(d => String(d?.reason || '').toUpperCase());
    if (s === 429 || g === 'RESOURCE_EXHAUSTED' || s === 503 || g === 'UNAVAILABLE') return 'quota';
    if (s === 401 || s === 403 || g === 'UNAUTHENTICATED' || g === 'PERMISSION_DENIED'
        || reasons.some(r => r === 'API_KEY_INVALID' || r === 'API_KEY_SERVICE_BLOCKED')) return 'key';
    return 'request';
}

export class GeminiError extends Error {
    constructor(message, { status = 0, googleStatus = '', reason = 'request', tier = null, model = null, keyLabel = null } = {}) {
        super(message);
        this.name = 'GeminiError';
        this.status = status;
        this.googleStatus = googleStatus;
        this.reason = reason;
        this.tier = tier;
        this.model = model;
        this.keyLabel = keyLabel;
    }
}

/** Text of the first candidate, thought parts left out. */
export function geminiText(json) {
    const parts = json?.candidates?.[0]?.content?.parts || [];
    return parts.map(p => (typeof p?.text === 'string' && !p.thought ? p.text : '')).join('');
}

/** The key groups from the environment, in the order they are tried. */
export function keysFromEnv(env = process.env) {
    const key2Free = String(env.GEMINI_KEY2_TIER || '').toLowerCase() === 'free';
    const k = (label) => (env[label] ? [{ label, key: String(env[label]).trim() }] : []);
    return {
        free: [...k('GOOGLE_AI_KEY'), ...(key2Free ? k('GOOGLE_AI_KEY_2') : [])].filter(x => x.key),
        paid: [...(key2Free ? [] : k('GOOGLE_AI_KEY_2')), ...k('GOOGLE_API_KEY')].filter(x => x.key),
    };
}

export const monthKey = (d = new Date()) => new Date(d).toISOString().slice(0, 7);

/** The MySQL store (migration 502). Loads utils/db.js only when first used, so importing this file opens nothing. */
export function dbSpendStore() {
    const db = async () => (await import('./db.js')).default;
    return {
        async get(month) {
            const [[row]] = await (await db()).execute('SELECT spend_usd, cap_reached_at FROM gemini_paid_spend WHERE month = ?', [month]);
            return { spendUsd: Number(row?.spend_usd || 0), capReachedAt: row?.cap_reached_at || null };
        },
        async add(month, usd, { inputTokens = 0, outputTokens = 0 } = {}) {
            await (await db()).execute(
                `INSERT INTO gemini_paid_spend (month, spend_usd, calls, input_tokens, output_tokens) VALUES (?, ?, 1, ?, ?)
                 ON DUPLICATE KEY UPDATE spend_usd = spend_usd + VALUES(spend_usd), calls = calls + 1,
                     input_tokens = input_tokens + VALUES(input_tokens), output_tokens = output_tokens + VALUES(output_tokens)`,
                [month, usd.toFixed(6), inputTokens, outputTokens]);
        },
        /** True only for the first caller in the month (across processes and restarts). */
        async markCapReached(month) {
            const conn = await db();
            await conn.execute('INSERT IGNORE INTO gemini_paid_spend (month) VALUES (?)', [month]);
            const [r] = await conn.execute('UPDATE gemini_paid_spend SET cap_reached_at = UTC_TIMESTAMP() WHERE month = ? AND cap_reached_at IS NULL', [month]);
            return Number(r?.affectedRows || 0) === 1;
        },
    };
}

/** Default "cap reached" notice: one feature-log post in the guild that holds #server-alerts. */
async function notifyCapReachedDefault({ month, spendUsd, capUsd }) {
    try {
        const client = global.botManager?.getDefaultClient?.();
        const channelId = process.env.SERVER_ALERTS_CHANNEL_ID || '1573581665169580154';
        const guild = client?.channels?.cache?.get(channelId)?.guild;
        if (!guild) return;
        const { logFeatureEvent } = await import('../core/feature-log.js');
        void logFeatureEvent(() => guild, 'system.aiBudgetReached', () => ({
            title: 'Gemini paid budget reached',
            description: `The paid Google AI key has spent its monthly budget. Until ${month} ends (UTC), Gemini runs on the free key only, and requests fail when that key is out of quota.`,
            fields: [['Month (UTC)', month], ['Spent (estimate)', `$${spendUsd.toFixed(2)}`], ['Cap', `$${capUsd.toFixed(2)}`]],
            footer: 'GEMINI_PAID_MONTHLY_CAP_USD · utils/gemini-client.js',
        }));
    } catch (e) {
        logger.debug(`[GeminiBudget] cap notice not posted: ${e.message}`);
    }
}

/**
 * @param {object} [o]
 * @param {Function} [o.fetchImpl]   fetch(url, init)
 * @param {() => {free: Array<{label,key}>, paid: Array<{label,key}>}} [o.keys]
 * @param {object} [o.store]         { get(month), add(month, usd, tokens), markCapReached(month) }
 * @param {() => number} [o.capUsd]
 * @param {() => Date} [o.now]
 * @param {Function} [o.notifyCapReached]
 */
export function createGeminiClient({
    fetchImpl = (...a) => fetch(...a),
    keys = () => keysFromEnv(),
    store = dbSpendStore(),
    capUsd = () => { const v = Number(process.env.GEMINI_PAID_MONTHLY_CAP_USD); return Number.isFinite(v) && v >= 0 ? v : 20; },
    now = () => new Date(),
    notifyCapReached = notifyCapReachedDefault,
} = {}) {
    const counters = { free_ok: 0, paid_ok: 0, fallbacks: 0, capped: 0, failed: 0 };
    const cache = { month: null, spendUsd: 0, at: 0 };
    const unknownLogged = new Set();
    let lastFallbackLog = 0;

    async function spendNow(month) {
        const { spendUsd } = await store.get(month);
        Object.assign(cache, { month, spendUsd, at: Date.now() });
        return spendUsd;
    }

    async function capReached(month, spendUsd) {
        counters.capped++;
        let first = false;
        try { first = await store.markCapReached(month); } catch (e) { logger.warn(`[GeminiBudget] could not record the cap: ${e.message}`); }
        if (!first) return;
        const cap = capUsd();
        logger.warn(`[GeminiBudget] cap reached: paid Gemini spend for ${month} is $${spendUsd.toFixed(2)} of $${cap.toFixed(2)}; paid keys are off until the month ends (UTC)`,
            { category: 'ai', month, spend_usd: Number(spendUsd.toFixed(4)), cap_usd: cap });
        await notifyCapReached({ month, spendUsd, capUsd: cap });
    }

    async function attempt({ key, label }, model, body, tier, { timeoutMs, signal }) {
        const signals = [AbortSignal.timeout(timeoutMs)];
        if (signal) signals.push(signal);
        let res;
        try {
            res = await fetchImpl(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
                body: typeof body === 'string' ? body : JSON.stringify(body),
                signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
            });
        } catch (e) {
            const timedOut = e?.name === 'TimeoutError' || e?.name === 'AbortError';
            return { error: new GeminiError(`Gemini ${model} ${timedOut ? 'timed out' : `request failed: ${e?.message || e}`}`, { reason: 'network', tier, model, keyLabel: label }) };
        }
        const json = await res.json().catch(() => null);
        if (!res.ok) {
            const reason = classifyGeminiFailure(res.status, json);
            const g = String(json?.error?.status || '');
            const msg = String(json?.error?.message || '').slice(0, 300);
            return { error: new GeminiError(`Gemini ${model} HTTP ${res.status}${g ? ` ${g}` : ''}${msg ? `: ${msg}` : ''}`, { status: res.status, googleStatus: g, reason, tier, model, keyLabel: label }) };
        }
        return { json };
    }

    async function record(model, json, body) {
        const answered = json?.modelVersion || model;
        const u = json?.usageMetadata || {};
        const { usd, known } = estimateCostUsd(answered, u, {
            grounded: isGrounded(body),
            searchQueries: json?.candidates?.[0]?.groundingMetadata?.webSearchQueries?.length || 0,
            at: now(),
        });
        if (!known && !unknownLogged.has(answered)) {
            unknownLogged.add(answered);
            logger.warn(`[GeminiBudget] no price for model ${answered}; counting it at the high default rate. Add it to GEMINI_PRICES in utils/gemini-client.js`, { category: 'ai' });
        }
        const month = monthKey(now());
        try {
            await store.add(month, usd, { inputTokens: Number(u.promptTokenCount) || 0, outputTokens: (Number(u.candidatesTokenCount) || 0) + (Number(u.thoughtsTokenCount) || 0) });
            const spend = await spendNow(month);
            logger.info(`[GeminiBudget] paid call: $${usd.toFixed(5)}, month ${month} $${spend.toFixed(4)} of $${capUsd().toFixed(2)}`,
                { category: 'ai', model: answered, cost_usd: Number(usd.toFixed(6)), spend_usd: Number(spend.toFixed(4)), cap_usd: capUsd() });
            if (spend >= capUsd()) await capReached(month, spend);
        } catch (e) {
            logger.warn(`[GeminiBudget] could not record a paid call ($${usd.toFixed(5)}): ${e.message}`, { category: 'ai' });
        }
        return usd;
    }

    /**
     * One generateContent request, free key first.
     * @param {object} o
     * @param {string} [o.model]           the model
     * @param {string[]} [o.models]        or several, tried in order within each key group (a quota error moves on
     *                                     to the next model; only models whose free attempt hit a quota error are
     *                                     tried on the paid keys)
     * @param {object|string} o.body       the generateContent request body
     * @param {string} [o.feature]         for logs
     * @param {number} [o.timeoutMs=60000] per attempt
     * @param {AbortSignal} [o.signal]
     * @param {(json) => boolean} [o.accept]  a 200 that fails this check (no image, unparseable) moves on to the next
     *                                     model in the same group; it never moves the request to the paid keys
     */
    async function generate({ model, models, body, feature = 'gemini', timeoutMs = 60_000, signal, accept } = {}) {
        const list = (models && models.length ? models : [model || process.env.GEMINI_MODEL || 'gemini-2.5-flash']).filter(Boolean);
        const { free, paid } = keys();
        if (!free.length && !paid.length) throw new GeminiError('Gemini is not configured (no Google AI key set)', { reason: 'key' });

        let quotaError = null;
        let lastError = null;
        let rejected = null;
        const paidModels = [];

        const tryGroup = async (group, tier, modelList, onQuota) => {
            for (const m of modelList) {
                let quotaHere = false;
                for (const k of group) {
                    const r = await attempt(k, m, body, tier, { timeoutMs, signal });
                    if (r.json) {
                        const costUsd = tier === 'paid' ? await record(m, r.json, body) : 0;
                        if (accept && !accept(r.json)) { rejected = { json: r.json, model: m, tier, keyLabel: k.label, costUsd }; break; }
                        counters[tier === 'paid' ? 'paid_ok' : 'free_ok']++;
                        return { json: r.json, model: m, tier, keyLabel: k.label, costUsd, accepted: true };
                    }
                    lastError = r.error;
                    if (r.error.reason === 'quota') { quotaHere = true; if (tier === 'free') quotaError = r.error; continue; }
                    if (r.error.reason === 'key') continue;       // this key is broken; the next key in the group may not be
                    break;                                         // the request itself failed (400, 404, network): next model
                }
                if (quotaHere && onQuota) onQuota(m);
            }
            return null;
        };

        const viaFree = await tryGroup(free, 'free', list, (m) => paidModels.push(m));
        if (viaFree) return viaFree;

        // No free key at all: the paid keys are the only route (still capped). Otherwise only after a quota error.
        const toPaid = free.length ? paidModels : list;
        if (paid.length && toPaid.length) {
            const month = monthKey(now());
            let spend = 0;
            try { spend = await spendNow(month); } catch (e) {
                // Unknown spend: fail closed, the paid keys stay unused until the store answers again.
                logger.warn(`[GeminiBudget] could not read the month's spend, paid keys skipped: ${e.message}`, { category: 'ai' });
                spend = Infinity;
            }
            if (spend >= capUsd()) {
                if (Number.isFinite(spend)) await capReached(month, spend);
            } else {
                if (Date.now() - lastFallbackLog > 60_000) {
                    lastFallbackLog = Date.now();
                    logger.info(`${LOG} free key out of quota for ${feature} (${quotaError?.status || 'no free key'}); using the paid key`, { category: 'ai', feature, model: toPaid[0] });
                }
                counters.fallbacks++;
                const viaPaid = await tryGroup(paid, 'paid', toPaid, null);
                if (viaPaid) return viaPaid;
            }
        }

        if (rejected) return { ...rejected, accepted: false };
        counters.failed++;
        throw quotaError || lastError || new GeminiError('Gemini request failed', { reason: 'request' });
    }

    /** Month-to-date numbers from the cache (refreshed by paid calls and by refresh()). */
    function status() {
        const month = monthKey(now());
        const spendUsd = cache.month === month ? cache.spendUsd : 0;
        return { month, spendUsd, capUsd: capUsd(), capped: spendUsd >= capUsd() };
    }

    async function refresh() {
        try { await spendNow(monthKey(now())); } catch { /* table missing or DB down: keep the last value */ }
        return status();
    }

    /** Numbers for the "[PerfMetrics] minute" line; resets the per-minute counters. */
    function perfMinute() {
        if (Date.now() - cache.at > 55_000) void refresh();
        const s = status();
        const out = { paid_usd: s.spendUsd, cap_usd: s.capUsd, ...counters };
        for (const k of Object.keys(counters)) counters[k] = 0;
        return out;
    }

    return { generate, status, refresh, perfMinute };
}

let shared = null;
const client = () => (shared ||= createGeminiClient());

export const geminiGenerate = (opts) => client().generate(opts);
export const geminiBudgetStatus = () => client().refresh();
export function geminiConfigured(env = process.env) {
    const k = keysFromEnv(env);
    return k.free.length + k.paid.length > 0;
}

// Month-to-date paid spend in every bot process's "[PerfMetrics] minute" line (gemini_paid_usd, gemini_cap_usd, ...).
if (!process.env.NODE_TEST_CONTEXT) {
    import('../core/perf/perf-metrics.js')
        .then(({ registerPerfSource }) => registerPerfSource('gemini', () => client().perfMinute()))
        .catch(() => { /* perf metrics are optional */ });
}

// ── @google/generative-ai look-alike, for the callers written against the SDK ───────────────────────────────────

const BLOCKED = new Set(['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII']);

function toParts(input) {
    if (typeof input === 'string') return [{ text: input }];
    if (Array.isArray(input)) return input.map(p => (typeof p === 'string' ? { text: p } : p));
    if (input?.parts) return input.parts;
    return [input];
}

function wrap(r) {
    const json = r.json || {};
    const cand = json.candidates?.[0];
    return {
        meta: { model: r.model, tier: r.tier, keyLabel: r.keyLabel, costUsd: r.costUsd },
        response: {
            candidates: json.candidates,
            usageMetadata: json.usageMetadata,
            promptFeedback: json.promptFeedback,
            text() {
                if (json.promptFeedback?.blockReason) throw new GeminiError(`Gemini response was blocked: ${json.promptFeedback.blockReason}`, { reason: 'request', model: r.model });
                if (cand && BLOCKED.has(cand.finishReason)) throw new GeminiError(`Gemini response was blocked: ${cand.finishReason}`, { reason: 'request', model: r.model });
                return geminiText(json);
            },
            functionCalls() {
                const calls = (cand?.content?.parts || []).filter(p => p.functionCall).map(p => p.functionCall);
                return calls.length ? calls : undefined;
            },
        },
    };
}

/**
 * getGenerativeModel()-like: { generateContent(input), startChat({ history }) -> { sendMessage(input), getHistory() } }.
 * params: { model, generationConfig, systemInstruction (string or Content), tools, toolConfig, safetySettings }
 */
export function geminiModel(params = {}, { feature = 'gemini', timeoutMs = 60_000, generate = geminiGenerate } = {}) {
    const { model, generationConfig, systemInstruction, tools, toolConfig, safetySettings } = params;
    const base = {};
    if (generationConfig) base.generationConfig = generationConfig;
    if (systemInstruction) base.systemInstruction = typeof systemInstruction === 'string' ? { parts: [{ text: systemInstruction }] } : systemInstruction;
    if (tools) base.tools = tools;
    if (toolConfig) base.toolConfig = toolConfig;
    if (safetySettings) base.safetySettings = safetySettings;
    const run = async (contents) => wrap(await generate({ model, body: { contents, ...base }, feature, timeoutMs }));
    return {
        generateContent: (input) => run(input?.contents ? input.contents : [{ role: 'user', parts: toParts(input) }]),
        startChat({ history = [] } = {}) {
            const turns = [...history];
            return {
                async sendMessage(input) {
                    const user = { role: 'user', parts: toParts(input) };
                    const res = await run([...turns, user]);
                    turns.push(user);
                    const content = res.response.candidates?.[0]?.content;
                    if (content) turns.push({ role: 'model', parts: content.parts || [] });
                    return res;
                },
                getHistory: async () => [...turns],
            };
        },
    };
}

export default { geminiGenerate, geminiText, geminiModel, geminiConfigured, geminiBudgetStatus, GEMINI_PRICES };
