/*
 * A compact, bounded copy of a message's embeds and Components V2 text (2026-11-22), stored in
 * message_logs.embeds_json so a delete log can say what an embed-only message (a go-live post, a bot reply, a
 * webhook post) said. Not a full copy: title, description, url, author name, footer, image/thumbnail url and up to
 * 8 fields per embed, at most 4 embeds, each piece truncated, the whole JSON at most MAX_JSON characters.
 * Tested in tests/delete-attribution.test.js.
 */

export const MAX_JSON = 6000;
const LIMITS = { title: 256, description: 1500, url: 400, author: 120, footer: 200, image: 400, fieldName: 100, fieldValue: 300, fields: 8, embeds: 4, componentText: 1500 };

const clip = (s, n) => {
    if (s === null || s === undefined) return undefined;
    const str = String(s);
    if (!str) return undefined;
    return str.length > n ? `${str.slice(0, n - 1)}…` : str;
};

function plain(embed) {
    // discord.js Embed (getters + .data), EmbedBuilder (.data) or a raw API object
    const d = embed?.data && typeof embed.data === 'object' ? embed.data : embed;
    return d || {};
}

function summarizeEmbed(embed) {
    const d = plain(embed);
    const out = {
        title: clip(d.title, LIMITS.title),
        description: clip(d.description, LIMITS.description),
        url: clip(d.url, LIMITS.url),
        author: clip(d.author?.name, LIMITS.author),
        footer: clip(d.footer?.text, LIMITS.footer),
        image: clip(d.image?.url, LIMITS.image),
        thumbnail: clip(d.thumbnail?.url, LIMITS.image),
    };
    const fields = (Array.isArray(d.fields) ? d.fields : []).slice(0, LIMITS.fields)
        .map((f) => ({ name: clip(f?.name, LIMITS.fieldName) || '', value: clip(f?.value, LIMITS.fieldValue) || '' }))
        .filter((f) => f.name || f.value);
    if (fields.length) out.fields = fields;
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return Object.keys(out).length ? out : null;
}

/** Text and media from Components V2 (containers, sections, text displays, media galleries, thumbnails). */
function componentText(components) {
    const texts = [];
    let image;
    const walk = (list, depth) => {
        if (!Array.isArray(list) || depth > 6) return;
        for (const c of list) {
            const d = plain(c);
            const type = d.type ?? c?.type;
            if (type === 10 && d.content) texts.push(String(d.content));               // TextDisplay
            if (type === 12 && !image) image = d.items?.[0]?.media?.url;                 // MediaGallery
            if (type === 11 && !image) image = d.media?.url;                             // Thumbnail
            walk(c?.components ?? d.components, depth + 1);
            if (c?.accessory || d.accessory) walk([c.accessory ?? d.accessory], depth + 1);
        }
    };
    walk(components, 0);
    const description = clip(texts.join('\n'), LIMITS.componentText);
    if (!description && !image) return null;
    const out = { kind: 'components' };
    if (description) out.description = description;
    if (image) out.image = clip(image, LIMITS.image);
    return out;
}

/**
 * The summary of a message's embeds (and V2 components) as an array, or null when there is none.
 * @param {{ embeds?: any[], components?: any[] }} message
 */
export function summarizeEmbeds(message) {
    const out = [];
    for (const e of (Array.isArray(message?.embeds) ? message.embeds : []).slice(0, LIMITS.embeds)) {
        const s = summarizeEmbed(e);
        if (s) out.push(s);
    }
    const comp = componentText(message?.components);
    if (comp) out.push(comp);
    return out.length ? out : null;
}

/** The summary as JSON for message_logs.embeds_json, kept under MAX_JSON by shortening descriptions, then dropping embeds. */
export function serializeEmbedSummary(summary) {
    if (!Array.isArray(summary) || !summary.length) return null;
    let items = summary.map((s) => ({ ...s, fields: s.fields ? s.fields.map((f) => ({ ...f })) : undefined }));
    let json = JSON.stringify(items);
    let cut = 1000;
    while (json.length > MAX_JSON && cut >= 100) {
        items = items.map((s) => ({ ...s, description: clip(s.description, cut), fields: s.fields?.map((f) => ({ name: f.name, value: clip(f.value, Math.min(cut, 300)) || '' })) }));
        json = JSON.stringify(items);
        cut = Math.floor(cut / 2);
    }
    while (json.length > MAX_JSON && items.length > 1) { items = items.slice(0, -1); json = JSON.stringify(items); }
    if (json.length > MAX_JSON) json = JSON.stringify([{ description: clip(items[0]?.title || items[0]?.description || '', 500) }]);
    return json;
}

/** Parse message_logs.embeds_json back (tolerant). */
export function parseEmbedSummary(json) {
    if (!json) return null;
    if (Array.isArray(json)) return json;
    try { const v = JSON.parse(json); return Array.isArray(v) && v.length ? v : null; } catch { return null; }
}

/** The summary as readable text for a log embed field (at most `max` characters). */
export function renderEmbedSummary(summaryOrJson, max = 1024) {
    const items = parseEmbedSummary(summaryOrJson);
    if (!items) return null;
    const parts = [];
    for (const s of items) {
        const lines = [];
        if (s.author) lines.push(`*${s.author}*`);
        if (s.title) lines.push(s.url ? `**${s.title}** (${s.url})` : `**${s.title}**`);
        else if (s.url) lines.push(s.url);
        if (s.description) lines.push(s.description);
        for (const f of s.fields || []) lines.push(`• ${f.name ? `${f.name}: ` : ''}${f.value}`);
        if (s.footer) lines.push(`_${s.footer}_`);
        if (s.image) lines.push(`Image: ${s.image}`);
        else if (s.thumbnail) lines.push(`Thumbnail: ${s.thumbnail}`);
        if (lines.length) parts.push(lines.join('\n'));
    }
    const text = parts.join('\n———\n');
    if (!text) return null;
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
