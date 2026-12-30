/*
 * What a preview reads from other sites: asked for once, not with every change in the form, and not waited for forever.
 */

const kept = new Map();   // key -> { until, answer }

/** The same answer for two minutes. */
export function remember(key, make, ms = 120_000) {
    const hit = kept.get(key);
    if (hit && hit.until > Date.now()) return hit.answer;
    const answer = Promise.resolve().then(make);
    kept.set(key, { until: Date.now() + ms, answer });
    answer.catch(() => kept.delete(key));
    if (kept.size > 300) kept.delete(kept.keys().next().value);
    return answer;
}

/** The answer, or null when the site refused or took too long. A late answer is there for the next look. */
export function fromSite(key, make, patience = 9000) {
    let timer;
    const tired = new Promise((resolve) => { timer = setTimeout(resolve, patience, null); });
    return Promise.race([remember(key, make).catch(() => null), tired]).finally(() => clearTimeout(timer));
}
