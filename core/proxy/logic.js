/**
 * Proxy members: the pure rules (no Discord, no database). Tested in tests/proxy-logic.test.js.
 *
 *   parseBrackets(example)        "[text]", "A: text", "text -a" → { prefix, suffix } (the word "text" marks the message)
 *   bracketsLabel(member)         the member's brackets written back as "[text]"
 *   matchBrackets(content, members)  → { member, content } for the member whose brackets wrap the message (the longest
 *                                 match wins, so "ab:" beats "a:"), or null. Case is ignored; the inside is trimmed.
 *   decideProxy({ content, members, system, fronters, hasFiles })
 *                                 → { member, content, latch, via: 'brackets' | 'autoproxy' } | { skip: 'escaped' | 'clear_latch' } | null
 *                                 Brackets first; then autoproxy: 'member' (one chosen member), 'front' (the first
 *                                 member at the front), 'latch' (whoever was proxied last). A message starting with \
 *                                 is sent as it is; \\ also lets go of the latch.
 *   webhookName(member, system)   the name the repost carries: display name or name, then the system tag. Discord refuses
 *                                 names containing "discord" or "clyde" and caps them at 80 characters.
 *   chunkContent(text, max)       a long message (Nitro allows 4,000 characters, a webhook 2,000) in pieces, cut at a
 *                                 line break or a space where it can be
 *   replyLine(ref)                the first line of a repost that answers another message (webhooks cannot reply)
 *   frontText(members)            "Ash (they/them) & Rowan"
 *   cleanColor(v)                 '#a1b2c3' | null
 *   cleanName(v)                  a member name: trimmed, no line breaks, at most 80 characters
 */
export const NAME_MAX = 80;
export const AFFIX_MAX = 40;
export const WEBHOOK_CONTENT_MAX = 2000;
export const AUTOPROXY_MODES = Object.freeze(['off', 'front', 'latch', 'member']);

const MARK = /text/i;

export function cleanName(v) {
    return String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, NAME_MAX);
}

/** "[text]" → { prefix: '[', suffix: ']' }. Returns null when there is no "text" or nothing around it. */
export function parseBrackets(example) {
    const s = String(example ?? '');
    const m = MARK.exec(s);
    if (!m) return null;
    const prefix = s.slice(0, m.index).trimStart().replace(/\s+$/, '');
    const suffix = s.slice(m.index + m[0].length).replace(/^\s+/, '').trimEnd();
    if (!prefix && !suffix) return null;
    if (prefix.length > AFFIX_MAX || suffix.length > AFFIX_MAX) return null;
    return { prefix: prefix || null, suffix: suffix || null };
}

export function bracketsLabel(member) {
    if (!member?.prefix && !member?.suffix) return '';
    return `${member.prefix || ''}text${member.suffix || ''}`;
}

/** Does `content` start with the prefix and end with the suffix (case ignored)? Returns the inside, or null. */
function inside(content, prefix, suffix) {
    const lower = content.toLowerCase();
    if (prefix && !lower.startsWith(prefix.toLowerCase())) return null;
    if (suffix && !lower.endsWith(suffix.toLowerCase())) return null;
    const start = prefix ? prefix.length : 0;
    const end = content.length - (suffix ? suffix.length : 0);
    if (end < start) return null;
    return content.slice(start, end).trim();
}

export function matchBrackets(content, members, { hasFiles = false } = {}) {
    const text = String(content ?? '');
    let best = null;
    for (const m of members || []) {
        if (!m?.prefix && !m?.suffix) continue;
        const body = inside(text, m.prefix, m.suffix);
        if (body == null) continue;
        if (!body && !hasFiles) continue;   // "[]" alone is not a message
        const len = (m.prefix?.length || 0) + (m.suffix?.length || 0);
        if (!best || len > best.len) best = { member: m, content: body, len };
    }
    return best ? { member: best.member, content: best.content } : null;
}

export function decideProxy({ content, members = [], system = null, fronters = [], hasFiles = false } = {}) {
    const text = String(content ?? '');
    if (text.startsWith('\\\\')) return { skip: 'clear_latch' };
    if (text.startsWith('\\')) return { skip: 'escaped' };
    const hit = matchBrackets(text, members, { hasFiles });
    if (hit) return { member: hit.member, content: hit.content, latch: system?.autoproxy_mode === 'latch', via: 'brackets' };
    if (!system || !text.trim() && !hasFiles) return null;
    const byId = (id) => (id == null ? null : members.find((m) => Number(m.id) === Number(id)) || null);
    let member = null;
    switch (system.autoproxy_mode) {
        case 'member': member = byId(system.autoproxy_member_id); break;
        case 'front': member = byId(fronters[0]?.id ?? fronters[0]?.member_id); break;
        case 'latch': member = byId(system.latch_member_id); break;
        default: member = null;
    }
    return member ? { member, content: text, latch: false, via: 'autoproxy' } : null;
}

const RESERVED = /discord|clyde/gi;
export function webhookName(member, system = null) {
    let name = cleanName(member?.display_name || member?.name || '');
    const tag = cleanName(system?.tag || '');
    if (tag) name = `${name} ${tag}`;
    // A zero-width space inside the word keeps it readable and lets Discord accept the name.
    name = name.replace(RESERVED, (w) => `${w[0]}\u200b${w.slice(1)}`);
    if (/^(everyone|here)$/i.test(name)) name = `${name}\u200b`;
    if (name.length < 1) name = 'Someone';
    return name.slice(0, NAME_MAX);
}

export function chunkContent(text, max = WEBHOOK_CONTENT_MAX) {
    let rest = String(text ?? '');
    const out = [];
    while (rest.length > max) {
        let cut = rest.lastIndexOf('\n', max);
        if (cut < max / 2) cut = rest.lastIndexOf(' ', max);
        if (cut < max / 2) cut = max;
        out.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^[ \n]/, '');
    }
    if (rest.length || !out.length) out.push(rest);
    return out;
}

/**
 * ref: { authorId, authorName, isWebhook, content, url }. The quoted text is one line, without links or mentions turning
 * into pings (the repost is sent with no allowed mentions anyway).
 */
export function replyLine(ref) {
    if (!ref?.url) return '';
    const who = ref.isWebhook || !ref.authorId ? `**${String(ref.authorName || 'someone').replace(/[*_`~|]/g, '').slice(0, 80)}**` : `<@${ref.authorId}>`;
    let snippet = String(ref.content || '').replace(/\s+/g, ' ').replace(/[[\]()]/g, '').trim();
    if (snippet.length > 80) snippet = `${snippet.slice(0, 79)}…`;
    return `-# ↪ ${who}${snippet ? `: ${snippet}` : ''} · [jump](${ref.url})`;
}

export function frontText(members) {
    const parts = (members || []).map((m) => {
        const name = cleanName(m.display_name || m.name);
        return m.pronouns ? `${name} (${String(m.pronouns).slice(0, 40)})` : name;
    }).filter(Boolean);
    if (parts.length <= 1) return parts[0] || '';
    return `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
}

export function cleanColor(v) {
    const s = String(v ?? '').trim().replace(/^#/, '');
    return /^[0-9a-f]{6}$/i.test(s) ? `#${s.toLowerCase()}` : null;
}

export default {
    NAME_MAX, AFFIX_MAX, WEBHOOK_CONTENT_MAX, AUTOPROXY_MODES,
    cleanName, parseBrackets, bracketsLabel, matchBrackets, decideProxy, webhookName, chunkContent, replyLine, frontText, cleanColor,
};
