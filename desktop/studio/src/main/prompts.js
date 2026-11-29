'use strict';
/*
 * Studio 0.2.23 (Wave F, gap #58): "Ask me on my PC" (step studio.prompt, capability 'prompt'). An automation stops, Studio
 * shows a small window on top of everything, and the answer goes back into the automation as {args.<name>} (the server
 * step waits for it, the same way "OBS: read a value" does). Off until the streamer ticks "Let automations ask me
 * questions" (Tools tab).
 *
 *   validatePrompt(p) → { ok, value, error }
 *     p = { kind: 'yesno' | 'text' | 'choice', title (≤ 80), message (≤ 500), choices (2-6, ≤ 60 each; for choice),
 *           timeoutSec (5-120, default 30), fallback (the answer when nobody answers; default '' / 'no') }
 *   normaliseAnswer(prompt, raw) → string | null     what the window sent, checked against the prompt (null = not valid)
 *   createPrompts({ enabled, show, now }) → { ask(params) → { answered, value, waitedMs }, pending }
 *     show(prompt) → Promise<raw answer | null>   main.js: a window; it resolves null when closed or timed out
 *     One window at a time; up to 5 more wait their turn, and each waits only as long as its own time allows.
 */
const err = (code, message) => Object.assign(new Error(message || code), { code });
const KINDS = Object.freeze(['yesno', 'text', 'choice']);
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, n);

function validatePrompt(p = {}) {
    const kind = KINDS.includes(p.kind) ? p.kind : 'yesno';
    const message = clean(p.message, 500);
    if (!message) return { ok: false, error: 'Write the question.' };
    const t = p.timeoutSec === '' || p.timeoutSec == null ? 30 : Number(p.timeoutSec);
    if (!Number.isFinite(t) || t < 5 || t > 120) return { ok: false, error: 'Wait 5 to 120 seconds for an answer.' };
    const out = { kind, title: clean(p.title, 80) || 'CertiFried Studio', message, timeoutSec: Math.round(t) };
    if (kind === 'choice') {
        const list = (Array.isArray(p.choices) ? p.choices : String(p.choices ?? '').split(/[\n|]+/)).map((c) => clean(c, 60)).filter(Boolean);
        const uniq = [...new Set(list)];
        if (uniq.length < 2 || uniq.length > 6) return { ok: false, error: 'Give 2 to 6 choices.' };
        out.choices = uniq;
    }
    const fb = clean(p.fallback, 200);
    out.fallback = kind === 'yesno' ? (fb === 'yes' ? 'yes' : 'no') : fb;
    return { ok: true, value: out };
}

function normaliseAnswer(prompt, raw) {
    if (raw == null) return null;
    const v = clean(raw, 200);
    if (prompt.kind === 'yesno') return v === 'yes' || v === 'no' ? v : null;
    if (prompt.kind === 'choice') return prompt.choices.includes(v) ? v : null;
    return v;
}

function createPrompts({ enabled = () => false, show, now = () => Date.now() } = {}) {
    let chain = Promise.resolve();
    let waiting = 0;
    const live = new Set();
    return {
        async ask(params = {}) {
            if (!enabled()) throw err('off', 'Questions are off in Studio (Tools tab)');
            const check = validatePrompt(params);
            if (!check.ok) throw err('bad_params', check.error);
            const prompt = check.value;
            if (waiting >= 6) throw err('busy', 'Too many questions are waiting');
            waiting++;
            const start = now();
            const job = chain.then(async () => {
                const left = prompt.timeoutSec * 1000 - (now() - start);
                if (left < 1000) return { answered: false, value: prompt.fallback, waitedMs: now() - start };
                const entry = { prompt: { ...prompt, timeoutMs: left } };
                live.add(entry);
                let raw = null;
                try {
                    raw = await Promise.race([
                        Promise.resolve(show(entry.prompt)),
                        new Promise((r) => { setTimeout(() => r(null), left + 500); }),
                    ]);
                } finally { live.delete(entry); }
                const v = normaliseAnswer(prompt, raw);
                return v === null ? { answered: false, value: prompt.fallback, waitedMs: now() - start } : { answered: true, value: v, waitedMs: now() - start };
            });
            chain = job.catch(() => {});
            try { return await job; } finally { waiting--; }
        },
        get pending() { return waiting; },
    };
}

module.exports = { KINDS, validatePrompt, normaliseAnswer, createPrompts };
