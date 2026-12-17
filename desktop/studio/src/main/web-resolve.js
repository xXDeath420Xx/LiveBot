'use strict';
/*
 * Voice browser: the website lookup chain (design §5.3, §5.7). Heard words in, one checked https:// address out.
 *
 *   createWebResolver({ lookup, fetchImpl, getSettings, isLiveLocked, logger, dnsMs = 1500, aiMs = 4000 })
 *     lookup(host)      Promise<boolean>, true when the host resolves (default: dns.promises.lookup)
 *     fetchImpl         fetch-alike used only for the local Ollama at 127.0.0.1:11434 (default: global fetch)
 *     getSettings()     voice.pc: sites [{ name, url }], webGuessAi, webAiModel, webFirstResult
 *     isLiveLocked()    true while live with PC control kept on: only steps 0-2 run, never DNS, AI or network
 *   → { resolve(words), aiModels() }
 *
 *   resolve(words) → { ok: true, url, step } | { ok: false, code: 'live' | 'bad_params' }
 *     0 said as an address ("orsokuma dot com"; with "dot" ahead of nicknames, Whisper's dotted form "orsokuma com" just
 *       after built-ins, so a nickname or a built-in still wins where it did)   1 a saved website nickname   2 a built-in site
 *     3 <name>.com resolves                        4 the local AI names a host that passes hostOk and resolves
 *     5 DuckDuckGo first result (webFirstResult)   6 Google search
 *   Steps 3 and 4 start together; the AI answer is used only when step 3 misses, and a pending AI request is aborted
 *   as soon as step 3 hits or after aiMs. Words arrive already through normaliseNumbers (the matcher does that), so
 *   numbers are not normalised again here. Nothing here throws; an unreachable Ollama is logged once per streak.
 */
const dns = require('node:dns');
const { normalise, similarity } = require('./voice-match');
const { MIN_SIM } = require('./pc-match');
const W = require('./web-address');

const OLLAMA = 'http://127.0.0.1:11434';
const MAX_WORDS = 6;

const defaultLookup = async (host) => { await dns.promises.lookup(host); return true; };

/** The promise's value, or `fallback` when it rejects or takes longer than ms. The timer never outlives the call. */
function within(promise, ms, fallback) {
    let timer;
    const late = new Promise((res) => { timer = setTimeout(() => res(fallback), ms); });
    return Promise.race([Promise.resolve(promise).catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

/** A model's answer as one bare host, or null. One trailing dot (end of a sentence: "orsokuma.com.") is dropped. */
function hostFromAnswer(text) {
    const first = String(text ?? '').trim().split(/\r?\n/)[0].trim().toLowerCase()
        .replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '').replace(/\.$/, '');
    return W.hostOk(first) ? first : null;
}

function createWebResolver({ lookup = defaultLookup, fetchImpl = globalThis.fetch, getSettings = () => ({}), isLiveLocked = () => false, logger = null, dnsMs = 1500, aiMs = 4000 } = {}) {
    const log = (lvl, m) => { try { logger?.[lvl]?.(`[web-resolve] ${m}`); } catch { /* ignore */ } };
    let aiFailing = false; // logged once per streak of Ollama failures

    const settings = () => { try { return getSettings() || {}; } catch { return {}; } };
    const resolves = async (host) => (await within((async () => lookup(host))(), dnsMs, false)) === true;

    function nickname(words, sites) {
        const spaced = normalise(words);
        const joined = spaced.replace(/ /g, '');
        let best = null;
        let bestScore = 0;
        for (const s of Array.isArray(sites) ? sites : []) {
            const name = normalise(s && s.name);
            if (!name) continue;
            const score = Math.max(similarity(spaced, name), similarity(joined, name.replace(/ /g, '')));
            if (score < MIN_SIM || score <= bestScore) continue;
            const url = W.nicknameUrl(s.url);
            if (url) { best = url; bestScore = score; }
        }
        return best;
    }

    /** Step 4: ask the local model. { answer: Promise<host | null>, cancel() }; answer never rejects. */
    function askAi(words, model) {
        const ctl = new AbortController();
        const prompt = `Reply with only the host name of the website a person means when they say: "${words}". If unsure, reply: none`;
        const work = (async () => {
            const res = await fetchImpl(`${OLLAMA}/api/generate`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, signal: ctl.signal,
                // think: false: a thinking model would otherwise think past the aiMs cutoff
                body: JSON.stringify({ model, prompt, stream: false, think: false, keep_alive: '30s', options: { temperature: 0 } }),
            });
            if (!res || !res.ok) throw new Error(`Ollama answered ${res && res.status}`);
            const body = await res.json();
            aiFailing = false;
            const host = hostFromAnswer(body && body.response);
            return host && (await resolves(host)) ? host : null;
        })();
        let timer;
        const late = new Promise((res) => { timer = setTimeout(() => { ctl.abort(); res(null); }, aiMs); });
        const answer = Promise.race([work, late]).catch((e) => {
            if (!ctl.signal.aborted && !aiFailing) { aiFailing = true; log('warn', `local AI unavailable, skipping it: ${e && e.message}`); }
            return null;
        }).finally(() => clearTimeout(timer));
        work.catch(() => {}); // an abandoned request may still fail later
        return { answer, cancel: () => { ctl.abort(); clearTimeout(timer); } };
    }

    async function resolve(words) {
        const spaced = typeof words === 'string' ? normalise(words) : '';
        const count = spaced ? spaced.split(' ').length : 0;
        if (!count || count > MAX_WORDS) return { ok: false, code: 'bad_params' };
        const set = settings();

        const said = W.spokenAddress(words, { dotless: false });
        if (said) return { ok: true, url: said, step: 0 };
        const nick = nickname(words, set.sites);
        if (nick) return { ok: true, url: nick, step: 1 };
        const built = W.builtIn(words);
        if (built) return { ok: true, url: built, step: 2 };
        // Whisper writes "orsokuma.com", which arrives as "orsokuma com": still said as an address (step 0, also while live)
        const dotted = W.spokenAddress(words);
        if (dotted) return { ok: true, url: dotted, step: 0 };

        let locked = true;
        try { locked = !!isLiveLocked(); } catch { /* a lock that cannot be read counts as locked */ }
        if (locked) return { ok: false, code: 'live' };

        const guess = W.comUrl(words);
        const ai = set.webGuessAi === false ? { answer: Promise.resolve(null), cancel() {} } : askAi(spaced, set.webAiModel || 'qwen2.5:7b');
        const hit = guess ? await resolves(guess.host) : false;
        if (hit) { ai.cancel(); return { ok: true, url: guess.url, step: 3 }; }
        const host = await ai.answer;
        if (host) return { ok: true, url: `https://${host}`, step: 4 };
        return set.webFirstResult === false ? { ok: true, url: W.searchUrl(spaced), step: 6 } : { ok: true, url: W.firstResultUrl(spaced), step: 5 };
    }

    /** Ollama's installed models; [] on any failure. One timer (aiMs) covers the request and its body; on it, aborted. */
    async function aiModels() {
        const ctl = new AbortController();
        let timer;
        const late = new Promise((res) => { timer = setTimeout(() => { ctl.abort(); res(null); }, aiMs); });
        const work = (async () => {
            const res = await fetchImpl(`${OLLAMA}/api/tags`, { signal: ctl.signal });
            if (!res || !res.ok) return [];
            const body = await res.json();
            return (Array.isArray(body && body.models) ? body.models : []).map((m) => m && m.name).filter((n) => typeof n === 'string' && n);
        })();
        work.catch(() => {}); // an abandoned request may still fail later
        try {
            const r = await Promise.race([work, late]);
            return Array.isArray(r) ? r : [];
        } catch { return []; } finally { clearTimeout(timer); }
    }

    return { resolve, aiModels };
}

module.exports = { createWebResolver };
