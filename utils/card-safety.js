/*
 * Birthday/greeting card safety (audit 2026-11-22 H2, H3).
 *
 * Field rules, applied when a card is saved AND again when it is rendered (rows saved before this existed):
 *   - URL fields: an absolute http:/https: URL, or a same-origin path ("/uploads/x.png"; not "//host" or "/\host").
 *     Anything else (javascript:, data:, vbscript:, ...) becomes null.
 *   - colour fields: #rgb .. #rrggbbaa only (they are interpolated into style="").
 *   - font fields: letters, digits and spaces only (also interpolated into style="").
 *
 * Ownership for people who made a card without signing in: a signed cookie listing card ids
 * (cf_my_cards = "<id>.<id>...~<hmac>"; HMAC-SHA256 with SESSION_SECRET). The old my_cards cookie was a plain
 * JSON list of public slugs that anyone could write, so anyone could edit, delete or list any card. It is
 * no longer trusted (it is cleared when seen). Signed-in creators are matched on creator_user_id as before.
 */
import crypto from 'crypto';

export const CARD_URL_FIELDS = Object.freeze([
    'wishlist_url', 'profile_link', 'custom_logo_url', 'card_background_url', 'board_bg_image_url',
    'background_music_url', 'ai_cover_url', 'avatar_url',
]);
export const CARD_COLOR_FIELDS = Object.freeze(['header_bg_color', 'board_bg_color', 'title_font_color', 'subtitle_font_color']);
export const CARD_FONT_FIELDS = Object.freeze(['title_font', 'subtitle_font']);

const MAX_URL = 2048;

/** http(s) absolute URL or same-origin path; otherwise null. */
export function safeCardUrl(value) {
    if (value === null || value === undefined) return null;
    const v = String(value).trim();
    if (!v || v.length > MAX_URL) return null;
    if (/^\/(?![/\\])/.test(v)) return /[\s<>"'`]/.test(v) ? null : v;
    let u;
    try { u = new URL(v); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.href;
}

export function safeCssColor(value) {
    const v = String(value ?? '').trim();
    return /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v) ? v : null;
}

export function safeFontName(value) {
    const v = String(value ?? '').trim();
    return /^[A-Za-z0-9 ]{1,60}$/.test(v) ? v : null;
}

/** A copy of a card row with every URL, colour and font field made safe for the templates. */
export function sanitizeCardForRender(card) {
    if (!card || typeof card !== 'object') return card;
    const out = { ...card };
    for (const f of CARD_URL_FIELDS) if (f in out && out[f] != null) out[f] = safeCardUrl(out[f]);
    for (const f of CARD_COLOR_FIELDS) if (f in out && out[f] != null) out[f] = safeCssColor(out[f]);
    for (const f of CARD_FONT_FIELDS) if (f in out && out[f] != null) out[f] = safeFontName(out[f]);
    return out;
}

// ---------------------------------------------------------------- anonymous ownership cookie

export const OWNER_COOKIE = 'cf_my_cards';
export const LEGACY_OWNER_COOKIE = 'my_cards';
const MAX_OWNED = 100;
const COOKIE_MAX_AGE = 365 * 24 * 60 * 60 * 1000;

function secret() {
    const s = process.env.CARD_OWNER_SECRET || process.env.SESSION_SECRET;
    if (!s) throw new Error('SESSION_SECRET is not set');
    return s;
}

function mac(payload, key = secret()) {
    return crypto.createHmac('sha256', key).update(`card-owner:v1:${payload}`).digest('base64url');
}

/** Encode ids into the signed cookie value. */
export function encodeOwnedCards(ids, key) {
    const list = [...new Set([...ids].map(Number).filter(n => Number.isSafeInteger(n) && n > 0))].slice(-MAX_OWNED);
    const payload = list.join('.');
    return `${payload}~${mac(payload, key)}`;
}

/** Decode a cookie value; a bad or missing signature yields an empty set. */
export function decodeOwnedCards(value, key) {
    const raw = String(value || '');
    const i = raw.lastIndexOf('~');
    if (i < 0) return new Set();
    const payload = raw.slice(0, i), sig = raw.slice(i + 1);
    let expected;
    try { expected = mac(payload, key); } catch { return new Set(); }
    const a = Buffer.from(sig), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return new Set();
    return new Set(payload ? payload.split('.').map(Number).filter(n => Number.isSafeInteger(n) && n > 0) : []);
}

export function ownedCardIds(req) {
    return decodeOwnedCards(req.cookies?.[OWNER_COOKIE]);
}

export function writeOwnedCardIds(res, ids) {
    res.cookie(OWNER_COOKIE, encodeOwnedCards(ids), {
        maxAge: COOKIE_MAX_AGE, httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/',
    });
}

/** Add one card to the requester's signed list (and drop the untrusted legacy cookie). */
export function rememberOwnedCard(req, res, cardId) {
    const ids = ownedCardIds(req);
    ids.add(Number(cardId));
    writeOwnedCardIds(res, ids);
    if (req.cookies?.[LEGACY_OWNER_COOKIE]) res.clearCookie(LEGACY_OWNER_COOKIE);
}

export function forgetOwnedCard(req, res, cardId) {
    const ids = ownedCardIds(req);
    if (ids.delete(Number(cardId))) writeOwnedCardIds(res, ids);
}

/** Signed-in creator/recipient, or a card id in the signed cookie. */
export function isCardOwner(req, card) {
    if (!card) return false;
    if (req.user?.id && (card.creator_user_id === req.user.id || card.user_id === req.user.id)) return true;
    return ownedCardIds(req).has(Number(card.id));
}

// ---------------------------------------------------------------- a card with a password

/**
 * Open a card with its password, for this browser session (the card page reads the same session key). The card is
 * found by its address or its share token, like the card page finds it; looking for the token only meant that a
 * locked card, whose form sends the address, never opened. Spaces around the password do not count: they are cut off
 * when it is set. Returns the page to go to; after a wrong password it carries ?error=, which the page puts in words.
 */
export async function unlockCard(db, { address, password, session }) {
    const page = `/card/${encodeURIComponent(address)}`;
    const [cards] = await db.execute('SELECT id, password_hash FROM birthday_cards WHERE slug = ? OR share_token = ? LIMIT 1', [address, address]);
    if (!cards.length) return page;   // the page itself says that there is no such card
    const hash = crypto.createHash('sha256').update(String(password ?? '').trim()).digest('hex');
    if (cards[0].password_hash && hash !== cards[0].password_hash) return `${page}?error=wrong_password`;
    if (session) session[`card_unlocked_${cards[0].id}`] = true;
    return page;
}

export default {
    safeCardUrl, safeCssColor, safeFontName, sanitizeCardForRender, isCardOwner, ownedCardIds, unlockCard,
    rememberOwnedCard, forgetOwnedCard, encodeOwnedCards, decodeOwnedCards, CARD_URL_FIELDS,
};
