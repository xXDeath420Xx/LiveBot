/**
 * The embed of a reaction-role panel, kept pure (no database, no Discord connection) so it can be
 * tested and shared by every path that draws a panel: buildPanelMessage (post, repost and the live
 * refresh), createReactionPanel, the server transfer and the auto-role-category re-render.
 *
 * Migration 515 gave a panel the rest of a custom embed, so a server moving from Dyno can rebuild
 * its role messages as they were:
 *   author_name / author_icon_url   the small line above the title (the icon needs a name)
 *   title_url                       makes the title a link
 *   footer_text / footer_icon_url   the footer (the icon needs text)
 *   show_role_list                  0 = leave out the "Available Roles" field
 * Every new column defaults to "not set" (and show_role_list to 1), so a panel that never touched
 * them renders exactly as before.
 */
import { EmbedBuilder, embedLength } from 'discord.js';

export const DEFAULT_PANEL_COLOR = '#a78bfa';
export const ROLE_LIST_FIELD_NAME = 'Available Roles';

/** Discord's limits for the parts this module sets. */
export const PANEL_EMBED_LIMITS = Object.freeze({
    author_name: 256,
    footer_text: 2048,
    url: 2048,
    total: 6000,
});

/** The columns migration 515 added, with the value a panel has when nobody set them. */
export const PANEL_EMBED_DEFAULTS = Object.freeze({
    author_name: null,
    author_icon_url: null,
    title_url: null,
    footer_text: null,
    footer_icon_url: null,
    show_role_list: 1,
});
export const PANEL_EMBED_COLUMNS = Object.freeze(Object.keys(PANEL_EMBED_DEFAULTS));

const URL_COLUMNS = new Set(['author_icon_url', 'title_url', 'footer_icon_url']);
const TEXT_LIMITS = { author_name: PANEL_EMBED_LIMITS.author_name, footer_text: PANEL_EMBED_LIMITS.footer_text };

/** Cut to `max` UTF-16 units without splitting a surrogate pair (half an emoji is invalid text). */
function truncate(s, max) {
    if (s.length <= max) return s;
    let cut = max;
    const code = s.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    return s.slice(0, cut);
}

/** A form posts `name=0&name=1` for a hidden input plus a checkbox; the last one wins. */
const lastOf = (v) => (Array.isArray(v) ? v[v.length - 1] : v);

/**
 * An http(s) link, normalised (URL#href), or null. Anything else (javascript:, data:, attachment:, a
 * bare word, a link with spaces in it, one longer than Discord takes) is not a link a panel can carry.
 */
export function cleanEmbedUrl(value) {
    value = lastOf(value);
    if (value === null || value === undefined) return null;
    const s = String(value).trim();
    if (!s || s.length > PANEL_EMBED_LIMITS.url || /\s/.test(s)) return null;
    let u;
    try { u = new URL(s); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return u.href.length > PANEL_EMBED_LIMITS.url ? null : u.href;
}

/** The panel's older link columns, which take the same http(s)-only rule when they are saved. */
export const PANEL_IMAGE_COLUMNS = Object.freeze(['thumbnail_url', 'image_url']);

/**
 * thumbnail_url / image_url from a request body, checked like the other links: only keys present
 * come back; a value that is not an http(s) link is stored as NULL and named in `rejected`.
 *
 * @returns {{ values: Record<string, string|null>, rejected: string[] }}
 */
export function cleanPanelImageFields(input) {
    const values = {};
    const rejected = [];
    if (!input || typeof input !== 'object') return { values, rejected };
    for (const col of PANEL_IMAGE_COLUMNS) {
        if (input[col] === undefined) continue;
        const raw = lastOf(input[col]);
        const url = cleanEmbedUrl(raw);
        if (!url && raw !== null && raw !== undefined && String(raw).trim() !== '') rejected.push(col);
        values[col] = url;
    }
    return { values, rejected };
}

/** Trimmed text cut to Discord's limit, or null when empty. */
export function cleanEmbedText(value, max) {
    value = lastOf(value);
    if (value === null || value === undefined) return null;
    const s = String(value).trim();
    return s ? truncate(s, max) : null;
}

/** 1 unless the value clearly means "off". Absent (an older row, an older client) means on. */
export function cleanRoleListFlag(value) {
    value = lastOf(value);
    if (value === 0 || value === false) return 0;
    const s = String(value ?? '').trim().toLowerCase();
    return (s === '0' || s === 'false' || s === 'off' || s === 'no') ? 0 : 1;
}

/**
 * The migration-515 fields from a request body (or any object), checked and trimmed.
 *
 * Only keys present in `input` come back, so a partial update leaves the others alone. A URL that is
 * not http(s) is stored as NULL and its column name listed in `rejected`, so the caller can say so.
 *
 * @returns {{ values: Record<string, string|number|null>, rejected: string[] }}
 */
export function cleanPanelEmbedFields(input) {
    const values = {};
    const rejected = [];
    if (!input || typeof input !== 'object') return { values, rejected };
    for (const col of PANEL_EMBED_COLUMNS) {
        if (input[col] === undefined) continue;
        const raw = lastOf(input[col]);
        if (col === 'show_role_list') {
            values[col] = cleanRoleListFlag(raw);
        } else if (URL_COLUMNS.has(col)) {
            const url = cleanEmbedUrl(raw);
            if (!url && raw !== null && raw !== undefined && String(raw).trim() !== '') rejected.push(col);
            values[col] = url;
        } else {
            values[col] = cleanEmbedText(raw, TEXT_LIMITS[col]);
        }
    }
    return { values, rejected };
}

/**
 * The cleaned fields that differ from a panel's defaults. Create paths write only these, so creating
 * an ordinary panel still works on a database that has not had migration 515 yet.
 */
export function nonDefaultEmbedFields(values) {
    const out = {};
    for (const [col, v] of Object.entries(values || {})) {
        if (col in PANEL_EMBED_DEFAULTS && v !== PANEL_EMBED_DEFAULTS[col]) out[col] = v;
    }
    return out;
}

// ── Is migration 515 in this database? ───────────────────────────────────────────────────────────
// Staging, CI and a restore can run this code before the migration. Writing a column that does not
// exist fails the whole INSERT/UPDATE, which lost every other change in the same save. So the save
// paths ask once which of the columns exist and leave the rest out (reported back as `ignored`).
// A full answer is kept for good; a partial one is asked again after a minute, so running the
// migration takes effect without a restart. A lookup that FAILS never turns into "no columns" — that
// would silently drop an author or footer edit. Because a full answer is kept, a lookup can only fail
// when there is none to fall back on, so the save is refused with a retryable error.
const COLUMN_RECHECK_MS = 60_000;
let columnCache = null;     // { at, have: Promise<Set<string>>, complete }

/** Thrown when the columns could not be looked up and no earlier full answer exists. */
export class PanelColumnsUnknownError extends Error {
    constructor(cause) {
        super('Could not check the database for the panel embed columns, so nothing was saved. Try again in a moment.');
        this.name = 'PanelColumnsUnknownError';
        this.code = 'RR_COLUMNS_UNKNOWN';
        this.retryable = true;
        this.status = 503;
        if (cause) this.cause = cause;
    }
}
export const isPanelColumnsUnknown = (err) => err?.code === 'RR_COLUMNS_UNKNOWN';

/** Forget the cached answer (tests; after running the migration by hand). */
export function resetPanelEmbedColumnCache() { columnCache = null; }

/**
 * Which migration-515 columns reaction_role_panels has, as a Set. `db` is anything with mysql2's
 * query(). A full answer is kept for good. A failed lookup is not cached and throws
 * PanelColumnsUnknownError (retryable) rather than guessing.
 */
export async function availablePanelEmbedColumns(db, now = Date.now()) {
    if (columnCache && (columnCache.complete || now - columnCache.at < COLUMN_RECHECK_MS)) return columnCache.have;
    const entry = { at: now, complete: false, have: null };
    entry.have = Promise.resolve()
        .then(() => db.query(
            `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'reaction_role_panels'
                AND COLUMN_NAME IN (${PANEL_EMBED_COLUMNS.map(() => '?').join(', ')})`,
            [...PANEL_EMBED_COLUMNS]))
        .then(([rows]) => {
            const have = new Set((rows || []).map(r => r.name ?? r.COLUMN_NAME).filter(Boolean));
            entry.complete = PANEL_EMBED_COLUMNS.every(c => have.has(c));
            return have;
        })
        .catch((err) => {
            if (columnCache === entry) columnCache = null;
            throw new PanelColumnsUnknownError(err);
        });
    columnCache = entry;
    return entry.have;
}

/**
 * Split cleaned migration-515 values into what this database can store and what it cannot.
 * `unavailable` lists only values that would have changed something (a default is a no-op anyway).
 *
 * @returns {Promise<{ write: Record<string, any>, unavailable: string[] }>}
 */
export async function writablePanelEmbedFields(db, values) {
    const keys = Object.keys(values || {});
    if (!keys.length) return { write: {}, unavailable: [] };
    const have = await availablePanelEmbedColumns(db);
    const write = {};
    const unavailable = [];
    for (const k of keys) {
        if (have.has(k)) write[k] = values[k];
        else if (values[k] !== PANEL_EMBED_DEFAULTS[k]) unavailable.push(k);
    }
    return { write, unavailable };
}

/**
 * Everything a panel save route needs from a request body for the link and embed columns.
 *
 *   images       thumbnail_url / image_url that were sent, http(s)-checked (NULL otherwise)
 *   embed        migration-515 columns to write: only the keys sent; on create only non-defaults;
 *                never a column this database lacks
 *   ignored      column names whose value was not saved as sent: a link that is not http(s)
 *                (saved empty), or a value for a column the database does not have yet
 *   unsupported  the subset of `ignored` left out because migration 515 has not run
 */
export async function preparePanelSave(db, body, { create = false } = {}) {
    const img = cleanPanelImageFields(body);
    const emb = cleanPanelEmbedFields(body);
    const { write, unavailable } = await writablePanelEmbedFields(db, create ? nonDefaultEmbedFields(emb.values) : emb.values);
    return {
        images: img.values,
        embed: write,
        ignored: [...new Set([...img.rejected, ...emb.rejected, ...unavailable])],
        unsupported: unavailable,
    };
}

/**
 * The author, title link and footer of an existing Discord embed (a discord.js Embed, an
 * EmbedBuilder, or API JSON), under this table's column names — what a rebuilt panel needs to
 * look like the message it replaces. Values are raw; the save path cleans them.
 */
export function originalEmbedExtras(embed) {
    const d = embed?.data ?? embed;
    if (!d || typeof d !== 'object') return {};
    const out = {};
    const put = (col, v) => { if (typeof v === 'string' && v.trim()) out[col] = v; };
    put('author_name', d.author?.name);
    put('author_icon_url', d.author?.icon_url ?? d.author?.iconURL);
    put('title_url', d.url);
    put('footer_text', d.footer?.text);
    put('footer_icon_url', d.footer?.icon_url ?? d.footer?.iconURL);
    return out;
}

/** False only when the panel says not to list its roles. A row from before migration 515 lists them. */
export function showsRoleList(panel) {
    if (!panel || panel.show_role_list === undefined || panel.show_role_list === null) return true;
    return cleanRoleListFlag(panel.show_role_list) === 1;
}

/**
 * Author, title link and footer for a stored panel, in the shape EmbedBuilder's setters take.
 * Checked again here because rows are also written by scripts and older code: a bad link must
 * leave the part out, never make Discord (or discord.js's validators) refuse the whole message.
 */
export function panelEmbedExtras(panel) {
    const out = {};
    if (!panel) return out;
    const authorName = cleanEmbedText(panel.author_name, PANEL_EMBED_LIMITS.author_name);
    if (authorName) {
        out.author = { name: authorName };
        const icon = cleanEmbedUrl(panel.author_icon_url);
        if (icon) out.author.iconURL = icon;
    }
    const url = cleanEmbedUrl(panel.title_url);
    if (url) out.url = url;
    const footerText = cleanEmbedText(panel.footer_text, PANEL_EMBED_LIMITS.footer_text);
    if (footerText) {
        out.footer = { text: footerText };
        const icon = cleanEmbedUrl(panel.footer_icon_url);
        if (icon) out.footer.iconURL = icon;
    }
    return out;
}

/** The same, as raw API embed fields (icon_url), for code that edits with a plain embed object. */
export function panelEmbedExtrasJSON(panel) {
    const x = panelEmbedExtras(panel);
    const out = {};
    if (x.author) out.author = { name: x.author.name, ...(x.author.iconURL ? { icon_url: x.author.iconURL } : {}) };
    if (x.url) out.url = x.url;
    if (x.footer) out.footer = { text: x.footer.text, ...(x.footer.iconURL ? { icon_url: x.footer.iconURL } : {}) };
    return out;
}

/**
 * Keep the embed inside Discord's 6000-character total by shortening the footer, then the author —
 * the two parts migration 515 added. A panel that does not use them is never changed here.
 */
function fitTotal(embed) {
    let over = embedLength(embed.data) - PANEL_EMBED_LIMITS.total;
    for (const part of ['footer', 'author']) {
        if (over <= 0) return;
        const key = part === 'footer' ? 'text' : 'name';
        const text = embed.data[part]?.[key];
        if (!text) continue;
        const keep = text.length - over;
        if (keep > 0) {
            embed.data[part][key] = truncate(text, keep);
            return;
        }
        over -= text.length;
        delete embed.data[part];
    }
}

/** Set a panel's author, title link and footer on an EmbedBuilder. Returns the embed. */
export function applyPanelEmbedExtras(embed, panel) {
    const x = panelEmbedExtras(panel);
    if (x.author) embed.setAuthor(x.author);
    if (x.url) embed.setURL(x.url);
    if (x.footer) embed.setFooter(x.footer);
    fitTotal(embed);
    return embed;
}

/**
 * The embed of a panel message.
 *
 * @param {object} panel      a reaction_role_panels row
 * @param {string} rolesText  the "Available Roles" lines; empty means no field
 */
export function buildPanelEmbed(panel, rolesText = '') {
    const embed = new EmbedBuilder()
        .setTitle(panel.panel_name)
        .setColor(panel.embed_color || DEFAULT_PANEL_COLOR);

    if (panel.description) embed.setDescription(panel.description);
    if (panel.thumbnail_url) embed.setThumbnail(panel.thumbnail_url);
    if (panel.image_url) embed.setImage(panel.image_url);

    // A dropdown with a remove option (e.g. the time zone preset) already lists every role, and a
    // panel whose own text lists its roles (a rebuilt Dyno message) can turn the field off.
    if (rolesText && !panel.clear_option_label && showsRoleList(panel)) {
        embed.addFields({ name: ROLE_LIST_FIELD_NAME, value: rolesText, inline: false });
    }

    return applyPanelEmbedExtras(embed, panel);
}

/** Discord's caps on one message's embeds. */
const MESSAGE_EMBED_MAX = 10;
const EMBED_FIELD_MAX = 25;

/**
 * The embeds a panel's message should carry when it is redrawn, keeping what the row cannot store.
 *
 * A panel row describes one embed whose only field is the role list, but a message posted by a
 * takeover script (rebuilt from Carl-bot or Dyno) can have fields of its own and extra embeds.
 * Redrawing from the row alone would wipe them, so the live message's other fields go back on the
 * panel embed, ahead of the role list, and its other embeds follow unchanged. If that breaks one of
 * Discord's limits the role list is left out first; if it still does not fit, the panel is drawn
 * from the row alone, as before.
 *
 * @param {Array<EmbedBuilder|object>} built  embeds from buildPanelMessage, the panel's own first
 * @param {Array<object>} live                the live message's embeds (discord.js Embed or API JSON)
 * @returns {object[]} embeds as API JSON
 */
export function keepLiveExtras(built, live) {
    const json = (e) => (e && typeof e.toJSON === 'function' ? e.toJSON() : { ...(e?.data ?? e) });
    const out = (built || []).filter(Boolean).map(json);
    const was = (live || []).filter(Boolean).map(json);
    if (!out.length || !was.length) return out;

    const extraFields = (was[0].fields || []).filter(f => f.name !== ROLE_LIST_FIELD_NAME);
    const extraEmbeds = was.slice(1);
    if (!extraFields.length && !extraEmbeds.length) return out;

    const [panel, ...rest] = out;
    const own = panel.fields || [];
    const embedsFor = (fields) => [{ ...panel, fields }, ...rest, ...extraEmbeds];
    const fits = (embeds) => embeds.length <= MESSAGE_EMBED_MAX
        && embeds[0].fields.length <= EMBED_FIELD_MAX
        && embeds.reduce((n, e) => n + embedLength(e), 0) <= PANEL_EMBED_LIMITS.total;

    for (const fields of [[...extraFields, ...own], [...extraFields, ...own.filter(f => f.name !== ROLE_LIST_FIELD_NAME)]]) {
        const embeds = embedsFor(fields);
        if (fits(embeds)) return embeds;
    }
    return out;
}
