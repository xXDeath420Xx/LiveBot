import crypto from 'crypto';

export function generateConnectionToken() {
    return crypto.randomBytes(24).toString('base64url');
}

export function pseudonymFor(customerId, guildId) {
    if (!customerId) customerId = 'anon';
    const hash = crypto.createHash('sha256').update(`${guildId}:${customerId}`).digest();
    const n = hash.readUInt32BE(0) % 9000 + 1000;
    return `Supporter #${n}`;
}

const MD_SPECIAL = /[\\`*_~|>#-]/g;
const MENTION_PATTERNS = [
    /@everyone/gi,
    /@here/gi,
    /<@&\d+>/g,
    /<@!?\d+>/g,
    /<#\d+>/g
];

export function sanitizeUserText(text) {
    if (text == null) return '';
    let out = String(text);
    for (const pat of MENTION_PATTERNS) {
        out = out.replace(pat, '[mention removed]');
    }
    out = out.replace(MD_SPECIAL, c => '\\' + c);
    return out;
}

export function truncate(text, max = 1024) {
    if (text == null) return '';
    const s = String(text);
    if (s.length <= max) return s;
    return s.slice(0, max - 1) + '…';
}

export function formatCurrency(amountMinorUnits, currencyCode) {
    const value = Number(amountMinorUnits) / 100;
    if (!currencyCode) {
        return value.toFixed(2);
    }
    try {
        return new Intl.NumberFormat('en-US', {
            style: 'currency',
            currency: currencyCode
        }).format(value);
    } catch {
        return `${value.toFixed(2)} ${currencyCode}`;
    }
}

/** An amount as Fourthwall sends it, in whole units: { value: 10, currency: 'USD' } is $10.00. */
export function money(amount) {
    const value = Number(amount?.value);
    if (amount?.value == null || !Number.isFinite(value)) return null;
    try {
        return new Intl.NumberFormat('en-US', { style: 'currency', currency: amount.currency }).format(value);
    } catch {
        return `${value.toFixed(2)} ${amount.currency || ''}`.trim();
    }
}

/**
 * The kinds of event a server gives a channel (fourthwall_event_routing.event_category). `on`: posted from the start,
 * once there is a channel. The others name promo codes or tell about single customers, so somebody chooses them.
 */
export const CATEGORIES = [
    { key: 'orders', label: 'Orders and gift purchases', on: true },
    { key: 'donations', label: 'Donations', on: true },
    { key: 'memberships', label: 'Memberships', on: true },
    { key: 'giveaways', label: 'Giveaways', on: true },
    { key: 'promotions', label: 'Promotions', hint: 'The post names the promo code.' },
    { key: 'newsletter', label: 'Newsletter sign-ups' },
    { key: 'thank_you', label: 'Thank-you messages sent' },
    { key: 'cart_abandoned', label: 'Abandoned carts' },
];

// Fourthwall's event types (https://docs.fourthwall.com/webhooks/event-types) and their kind. ORDER_UPDATED is left
// out: it comes with every change of status, address or email, and a second "New order" would be wrong.
export const EVENT_CATEGORY_MAP = {
    ORDER_PLACED: 'orders',
    GIFT_PURCHASE: 'orders',
    DONATION: 'donations',
    SUBSCRIPTION_PURCHASED: 'memberships',
    SUBSCRIPTION_CHANGED: 'memberships',
    SUBSCRIPTION_EXPIRED: 'memberships',
    GIFT_DRAW_STARTED: 'giveaways',
    GIFT_DRAW_ENDED: 'giveaways',
    PROMOTION_CREATED: 'promotions',
    PROMOTION_UPDATED: 'promotions',
    PROMOTION_STATUS_CHANGED: 'promotions',
    NEWSLETTER_SUBSCRIBED: 'newsletter',
    THANK_YOU_SENT: 'thank_you',
    CART_ABANDONED_1H: 'cart_abandoned',
    CART_ABANDONED_24H: 'cart_abandoned',
    CART_ABANDONED_72H: 'cart_abandoned'
};

export const ALL_EVENT_TYPES = Object.keys(EVENT_CATEGORY_MAP);

/** fourthwall_connections.webhook_ids: [{ id, refusedAt }]. refusedAt: since when events do not fit the saved signing secret. */
export function webhooksOf(connection) {
    const saved = connection?.webhook_ids;
    try {
        const list = typeof saved === 'string' ? JSON.parse(saved) : saved;
        return Array.isArray(list) ? list.filter((w) => w?.id) : [];
    } catch {
        return [];
    }
}

/** "name-shop" from "name-shop.fourthwall.com" or a link to it. Null when it is something else. */
export function shopHandleOf(address) {
    const host = String(address || '').trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/\.fourthwall\.com$/, '');
    return /^[a-z0-9-]{1,100}$/.test(host) ? host : null;
}

export const EMBED_DEFAULT_COLOR = 0xFF6B35;

export function parseHexColor(hex) {
    if (!hex) return EMBED_DEFAULT_COLOR;
    const m = String(hex).replace(/^#/, '');
    if (!/^[0-9a-fA-F]{6}$/.test(m)) return EMBED_DEFAULT_COLOR;
    return parseInt(m, 16);
}
