/**
 * Translation client: two engines, the self-hosted LibreTranslate and Google, one as the fallback for the other.
 * The bot's own translator puts Google first (`prefer: 'google'`): LibreTranslate turns everyday German into English
 * nobody says ("Ich hab keinen Bock mehr" -> "I don't have a buck anymore", Google: "I don't feel like it anymore").
 * When Google fails or rate-limits it is skipped for GOOGLE_COOLDOWN_MS and LibreTranslate answers. The factory's
 * own default stays LibreTranslate first. Results are cached
 * and each guild has a token bucket so background translation cannot flood the engines.
 * Pure of DB and Discord: the logger is injectable so tests (and later modules) stay connection-free.
 */
import { translate as googleTranslate } from '@vitalets/google-translate-api';
import { createHash } from 'node:crypto';
import { googleCode, langFromGoogleCode, normalizeDetected } from './langs.js';
import { maskTokens, restoreTokens, splitChunks } from './text.js';

const TIMEOUT_MS = 8000;
const CACHE_MAX = 5000;
const CACHE_TTL_MS = 60 * 60 * 1000;
const LIMIT_LOG_MS = 60 * 1000;
const GOOGLE_COOLDOWN_MS = 5 * 60 * 1000;

/**
 * What a failed engine call may say in the log: the error's kind, code and HTTP status. Our own errors
 * ("libretranslate /translate 503", "google: no text") are kept as they are; any other message is left
 * out, because a third-party error message could quote the text being translated.
 */
export function errorInfo(err) {
    const own = typeof err?.message === 'string' && /^(libretranslate|google)(: | \/)/.test(err.message);
    const status = err?.status ?? err?.statusCode ?? err?.response?.status
        ?? (own ? Number(/ (\d{3})$/.exec(err.message)?.[1]) || null : null);
    return {
        kind: err?.name ?? typeof err,
        code: err?.code ?? err?.cause?.code ?? null,
        status: status ?? null,
        ...(own ? { error: err.message } : {}),
    };
}

async function defaultGoogle(q, { from, to }) {
    const r = await googleTranslate(q, { from: from === 'auto' ? from : googleCode(from), to: googleCode(to), fetchOptions: { signal: AbortSignal.timeout(TIMEOUT_MS) } });
    const src = r.raw?.src ?? null;
    return { text: r.text, from: langFromGoogleCode(src) ?? src };
}

export function createTranslator({
    fetchImpl = fetch,
    libreUrl = process.env.TRANSLATE_URL || process.env.LIBRETRANSLATE_URL || 'http://127.0.0.1:5005',
    google = defaultGoogle,
    now = Date.now,
    rate = { perMin: 60, burst: 20 },
    logger = null,
    cacheMax = CACHE_MAX,
    cacheTtlMs = CACHE_TTL_MS,
    prefer = 'libre',
} = {}) {
    let googleDownUntil = 0;
    const base = String(libreUrl).replace(/\/+$/, '');
    const cache = new Map();
    const buckets = new Map();

    // Never logs message text: only the error kind, its code or HTTP status, and the language pair.
    const warn = (msg, err, langs = {}) => {
        try { logger?.warn?.(`[Translate] ${msg}`, { ...errorInfo(err), from: langs.from ?? null, to: langs.to ?? null }); } catch { /* logging must never throw */ }
    };

    async function libreCall(path, body) {
        const res = await fetchImpl(`${base}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`libretranslate ${path} ${res.status}`);
        return res.json();
    }

    const limitLogged = new Map(); // bucket key -> last "over the limit" log time

    function logLimit(key, t) {
        if (t - (limitLogged.get(key) ?? -Infinity) < LIMIT_LOG_MS) return;
        limitLogged.set(key, t);
        if (limitLogged.size > 1000) for (const [k, v] of limitLogged) if (t - v >= LIMIT_LOG_MS) limitLogged.delete(k);
        try { logger?.warn?.(`[Translate] ${key} is over the translation limit; background translations are being skipped`); } catch { /* logging must never throw */ }
    }

    /**
     * Token bucket per guild (and per `bucket` name, e.g. 'voice' captions, so voice and text cannot starve
     * each other); 'user' priority (a person asked) always passes. `consume: false` only looks.
     * Going over the limit is logged once a minute per bucket.
     */
    function check(guildId, priority, bucket, consume) {
        if (priority === 'user') return true;
        const key = `${guildId ?? 'global'}${bucket ? `:${bucket}` : ''}`;
        const t = now();
        let b = buckets.get(key);
        if (!b) { b = { tokens: rate.burst, at: t }; buckets.set(key, b); }
        b.tokens = Math.min(rate.burst, b.tokens + Math.max(0, t - b.at) * (rate.perMin / 60000));
        b.at = t;
        if (b.tokens < 1) { logLimit(key, t); return false; }
        if (consume) b.tokens -= 1;
        return true;
    }
    const allow = (guildId, priority = 'background', bucket = null) => check(guildId, priority, bucket, true);
    /** Like allow() but takes no token: lets callers skip expensive work for a throttled guild. */
    const canAllow = (guildId, priority = 'background', bucket = null) => check(guildId, priority, bucket, false);

    // LRU: a Map iterates in insertion order, so delete + set on a hit moves the entry to the newest end.
    const cacheKey = (to, text) => createHash('sha1').update(`${to}|${text}`).digest('hex');
    function cacheGet(key) {
        const hit = cache.get(key);
        if (!hit) return null;
        cache.delete(key);
        if (now() - hit.at > cacheTtlMs) return null;
        cache.set(key, hit);
        return { ...hit.value };
    }
    function cacheSet(key, value) {
        cache.delete(key);
        while (cache.size >= cacheMax) cache.delete(cache.keys().next().value);
        cache.set(key, { at: now(), value: { ...value } });
    }

    async function viaLibre(chunks, from, to) {
        const out = [];
        let detected = from === 'auto' ? null : from;
        for (const q of chunks) {
            const r = await libreCall('/translate', { q, source: from, target: to, format: 'text' });
            if (typeof r?.translatedText !== 'string') throw new Error('libretranslate: no translatedText');
            if (!detected) detected = normalizeDetected(r.detectedLanguage?.language) ?? null;
            out.push(r.translatedText);
        }
        return { parts: out, from: detected };
    }

    async function viaGoogle(chunks, from, to) {
        const out = [];
        let detected = from === 'auto' ? null : from;
        for (const q of chunks) {
            const r = await google(q, { from, to });
            if (typeof r?.text !== 'string') throw new Error('google: no text');
            if (!detected) detected = r.from ?? null;
            out.push(r.text);
        }
        return { parts: out, from: detected };
    }

    async function translate(text, { to, from = 'auto', guildId = null, priority = 'background', bucket = null } = {}) {
        if (typeof text !== 'string' || !text.trim() || !to) return null;
        const key = cacheKey(to, text);
        const cached = cacheGet(key);
        if (cached) return cached;
        if (!allow(guildId, priority, bucket)) return null;

        const { masked, tokens } = maskTokens(text);
        const chunks = splitChunks(masked);
        let engine;
        let result;
        if (prefer === 'google' && now() >= googleDownUntil) {
            engine = 'google';
            try {
                result = await viaGoogle(chunks, from, to);
            } catch (err) {
                googleDownUntil = now() + GOOGLE_COOLDOWN_MS;
                warn('google translate failed, using libretranslate for a while', err, { from, to });
                engine = 'libre';
                try {
                    result = await viaLibre(chunks, from, to);
                } catch (err2) {
                    warn('libretranslate failed too', err2, { from, to });
                    return null;
                }
            }
        } else {
            engine = 'libre';
            try {
                result = await viaLibre(chunks, from, to);
            } catch (err) {
                warn('libretranslate failed, falling back to google', err, { from, to });
                engine = 'google';
                try {
                    result = await viaGoogle(chunks, from, to);
                } catch (err2) {
                    if (prefer === 'google') googleDownUntil = now() + GOOGLE_COOLDOWN_MS;
                    warn('google translate failed', err2, { from, to });
                    return null;
                }
            }
        }

        const detectedFrom = result.from ?? (from === 'auto' ? null : from);
        const value = detectedFrom && detectedFrom === to
            ? { text, from: detectedFrom, to, engine }
            : { text: restoreTokens(result.parts.join(' '), tokens), from: detectedFrom, to, engine };
        cacheSet(key, value);
        return { ...value };
    }

    /**
     * Language detection via LibreTranslate. Confidence is scaled to 0-1; codes are ours (zh-Hans gives zh, pt-BR gives pb).
     * { lang, confidence } is the best guess; `candidates` holds the top 3 (best first) for pickServerCandidate.
     * Null when unavailable.
     */
    async function detect(text) {
        if (typeof text !== 'string' || !text.trim()) return null;
        try {
            const r = await libreCall('/detect', { q: maskTokens(text).masked });
            const candidates = (Array.isArray(r) ? r : [])
                .filter((c) => c?.language)
                .slice(0, 3)
                .map((c) => ({ lang: normalizeDetected(c.language), confidence: Math.max(0, Math.min(1, Number(c.confidence) / 100)) }));
            if (!candidates.length) return null;
            return { ...candidates[0], candidates };
        } catch (err) {
            warn('libretranslate detect failed', err);
            return null;
        }
    }

    return { translate, detect, allow, canAllow };
}

// The project logger, loaded on first use: importing utils/logger.js here would open log files for every
// test that only wants the pure translator.
const projectLogger = {
    warn(msg, meta) {
        import('../../utils/logger.js').then((m) => m.default.warn(msg, meta)).catch(() => { /* logging must never throw */ });
    },
};

/**
 * Which engine gets the text first. People are told it is Google: the Translation page, its guide, /privacy, /legal/data and
 * the notices in voice channels (captions.js). Change those texts together with this (tests/translation-disclosure.test.js).
 */
export const FIRST_ENGINE = process.env.TRANSLATE_PREFER === 'libre' ? 'libre' : 'google';
const defaultTranslator = createTranslator({ logger: projectLogger, prefer: FIRST_ENGINE });
export const translate = defaultTranslator.translate;
export const detect = defaultTranslator.detect;
export const allow = defaultTranslator.allow;
export const canAllow = defaultTranslator.canAllow;
export default defaultTranslator;
