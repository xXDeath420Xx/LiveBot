/**
 * Auto-fix, step 2 (pure): check what Claude handed back before anything is stored or shown to the owner.
 *
 * Claude's answer is untrusted. Anything that is not a plain, well-formed item for one of today's candidates is
 * dropped with a reason; an answer that is not JSON at all fails the whole run. Branch, sha, test paths and file
 * paths are later passed to git and node, so they are held to strict patterns here (see the apply step).
 */

export const MAX_FIXES = 3;
export const MAX_TEXT = 600;
export const MAX_FILES = 20;
export const MAX_TESTS = 10;
export const MAX_PATH = 200;

const VERDICTS = Object.freeze(['fix', 'no_fix', 'needs_owner']);
const BRANCH_RE = /^autofix-\d{8}-\d{1,6}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const TEST_RE = /^tests\/[A-Za-z0-9._/-]+\.test\.m?js$/;
const FILE_RE = /^[A-Za-z0-9._/-]+$/;

export const isTestPath = (p) => typeof p === 'string' && p.length <= MAX_PATH && TEST_RE.test(p) && !p.includes('..');

export function isFilePath(p) {
    if (typeof p !== 'string' || p.length > MAX_PATH || !FILE_RE.test(p) || p.startsWith('/') || p.startsWith('-')) return false;
    return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..' && seg !== '.git');
}

const isList = (v, ok, max) => Array.isArray(v) && v.length > 0 && v.length <= max && v.every(ok);

/** Pull the `{ items }` payload out of Claude's text: plain JSON, a fenced block, text around one object, or the CLI envelope. */
function extractPayload(text, depth = 0) {
    if (typeof text !== 'string' || !text.trim()) return { error: 'empty result' };
    let s = text.trim();
    const fenced = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    if (fenced) s = fenced[1];
    let value;
    try {
        value = JSON.parse(s);
    } catch {
        const a = s.indexOf('{');
        const b = s.lastIndexOf('}');
        if (a < 0 || b <= a) return { error: 'result is not valid JSON' };
        try { value = JSON.parse(s.slice(a, b + 1)); } catch { return { error: 'result is not valid JSON' }; }
    }
    if (Array.isArray(value)) return { items: value };
    if (value && typeof value === 'object') {
        if (Array.isArray(value.items)) return { items: value.items };
        if (value.structured_output && typeof value.structured_output === 'object') return extractPayload(JSON.stringify(value.structured_output), depth + 1);
        if (depth === 0 && typeof value.result === 'string') return extractPayload(value.result, depth + 1);
    }
    return { error: 'result has no items list' };
}

const clip = (v) => (typeof v === 'string' ? v.trim().slice(0, MAX_TEXT).trim() : '');

/** Validate one entry; returns `{ item }` or `{ reason }`. */
function checkItem(raw, bySignature) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { reason: 'not an object' };
    const cand = typeof raw.signature === 'string' ? bySignature.get(raw.signature) : undefined;
    if (!cand) return { reason: 'signature is not a candidate' };
    if (!VERDICTS.includes(raw.verdict)) return { reason: 'unknown verdict' };
    const cause = clip(raw.cause);
    const summary = clip(raw.summary);
    if (!cause) return { reason: 'missing cause' };
    if (!summary) return { reason: 'missing summary' };
    const item = { signature: cand.signature, level: cand.level, verdict: raw.verdict, cause, summary };
    if (raw.verdict !== 'fix') return { item };
    if (typeof raw.branch !== 'string' || !BRANCH_RE.test(raw.branch)) return { reason: 'bad branch' };
    if (typeof raw.sha !== 'string' || !SHA_RE.test(raw.sha)) return { reason: 'bad sha' };
    if (!isList(raw.files, isFilePath, MAX_FILES)) return { reason: 'bad files' };
    if (!isList(raw.tests, isTestPath, MAX_TESTS)) return { reason: 'bad tests (must be tests/*.test.js paths, not commands)' };
    return { item: { ...item, branch: raw.branch, sha: raw.sha, files: [...new Set(raw.files)], tests: [...new Set(raw.tests)] } };
}

/**
 * Check Claude's answer against today's candidates.
 * Returns `{ ok, items, rejected, error? }`; `ok` is false only when the text cannot be read as a result at all.
 */
export function parseResult(text, candidates) {
    const payload = extractPayload(text);
    if (payload.error) return { ok: false, items: [], rejected: [], error: payload.error };

    const bySignature = new Map(candidates.map((c) => [c.signature, c]));
    const items = [];
    const rejected = [];
    const seen = new Set();
    const fixRefs = new Set(); // branch and sha of every accepted fix: two items may not claim the same commit
    let fixes = 0;
    for (const raw of payload.items) {
        const sig = raw && typeof raw.signature === 'string' ? raw.signature : undefined;
        const entry = (reason) => rejected.push(sig === undefined ? { reason } : { signature: sig, reason });
        const { item, reason } = checkItem(raw, bySignature);
        if (!item) { entry(reason); continue; }
        if (seen.has(item.signature)) { entry('duplicate signature'); continue; }
        if (item.verdict === 'fix' && (fixRefs.has(`b:${item.branch}`) || fixRefs.has(`s:${item.sha}`))) { entry('duplicate fix'); continue; }
        if (item.verdict === 'fix' && fixes >= MAX_FIXES) { entry('too many fixes'); continue; }
        seen.add(item.signature);
        if (item.verdict === 'fix') { fixes++; fixRefs.add(`b:${item.branch}`); fixRefs.add(`s:${item.sha}`); }
        items.push(item);
    }
    return { ok: true, items, rejected };
}
