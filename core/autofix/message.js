/**
 * Auto-fix, step 3 (pure): the one DM the owner gets per run.
 *
 * `items` are stored rows: { id, status: 'proposed' | 'no_fix' | 'needs_owner', signature, summary, cause, diffstat }.
 * `proposed` rows get Ship/Skip buttons; the custom ids are what the bot's button handler matches (autofix:ship:<id>).
 * Every item line carries a short tag of its signature (so the owner can tell which error it is); `no_fix` and
 * `needs_owner` lines also carry the cause (why no code change / what decision is needed), fixes get theirs below.
 */

export const MAX_CONTENT = 2000;

const STYLE_SECONDARY = 2;
const STYLE_SUCCESS = 3;

const LABEL = Object.freeze({ proposed: 'Fix ready', no_fix: 'No code fix', needs_owner: 'Needs you' });

const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1)).trimEnd()}…`);
const stat = (v) => String(v ?? '').replace(/```/g, "'''").trim();
export const TAG_MAX = 60;
/** The signature's start as inline code: one line, no backticks (they would end the code span), at most TAG_MAX chars. */
const tag = (sig) => {
    const t = clip(oneLine(sig).replace(/`/g, "'"), TAG_MAX);
    return t ? ` \`${t}\`` : '';
};

function compose({ items, rejected, days }, limit) {
    const lines = [`**Auto-fix, ${days.join(', ')} (UTC)**`];
    for (const it of items) {
        const label = it.status === 'proposed' ? `${LABEL.proposed} #${it.id}` : LABEL[it.status];
        const cause = it.status === 'proposed' ? '' : oneLine(it.cause);
        lines.push(`${label}${tag(it.signature)}: ${clip(oneLine(it.summary), limit)}${cause ? ` Cause: ${clip(cause, limit)}` : ''}`);
    }
    if (rejected.length) {
        const reasons = [...new Set(rejected.map((r) => oneLine(r.reason)))].join('; ');
        lines.push(`Dropped ${rejected.length}: ${clip(reasons, limit)}`);
    }
    for (const it of items.filter((i) => i.status === 'proposed')) {
        lines.push('', `#${it.id} cause: ${clip(oneLine(it.cause), limit)}`);
        const ds = stat(it.diffstat);
        if (ds) lines.push('```', clip(ds, limit + 100), '```');
    }
    return lines.join('\n');
}

/**
 * -> { content, components, fixIds } or null when there is nothing to tell (all no_fix, nothing dropped).
 * Content never exceeds 2000 characters: long text is shortened evenly until it fits.
 */
export function buildRunMessage({ items = [], rejected = [], days = [] } = {}) {
    if (!items.some((i) => i.status !== 'no_fix') && rejected.length === 0) return null;

    let content = '';
    for (let limit = 300; limit >= 20; limit -= 20) {
        content = compose({ items, rejected, days }, limit);
        if (content.length <= MAX_CONTENT) break;
    }
    if (content.length > MAX_CONTENT) content = `${content.slice(0, MAX_CONTENT - 1)}…`;

    const fixIds = items.filter((i) => i.status === 'proposed').map((i) => i.id);
    const components = fixIds.map((id) => ({
        type: 1,
        components: [
            { type: 2, style: STYLE_SUCCESS, label: `Ship #${id}`, custom_id: `autofix:ship:${id}` },
            { type: 2, style: STYLE_SECONDARY, label: `Skip #${id}`, custom_id: `autofix:skip:${id}` },
        ],
    }));
    return { content, components, fixIds };
}
