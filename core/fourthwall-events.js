/*
 * What a Fourthwall shop sends us, and the message it becomes. Every webhook is { id, type, createdAt, testMode, data };
 * the shape of `data` for each type is under "Events" on https://docs.fourthwall.com/api-reference.
 *
 * readEvent() keeps only what the message needs. A customer's email and address stop there: the email is used once, to
 * give somebody whose name is not shown the same "Supporter #1234" every time.
 */
import { EmbedBuilder } from 'discord.js';
import { EVENT_CATEGORY_MAP, money, parseHexColor, pseudonymFor, sanitizeUserText, truncate } from './fourthwall-helpers.js';

const TITLES = {
    ORDER_PLACED: 'New order', GIFT_PURCHASE: 'New gift purchase', DONATION: 'New donation',
    SUBSCRIPTION_PURCHASED: 'New member', SUBSCRIPTION_CHANGED: 'Membership changed', SUBSCRIPTION_EXPIRED: 'Membership ended',
    GIFT_DRAW_STARTED: 'Giveaway started', GIFT_DRAW_ENDED: 'Giveaway ended',
    PROMOTION_CREATED: 'New promotion', PROMOTION_UPDATED: 'Promotion changed', PROMOTION_STATUS_CHANGED: 'Promotion changed',
    NEWSLETTER_SUBSCRIBED: 'New newsletter subscriber', THANK_YOU_SENT: 'Thank-you sent',
    CART_ABANDONED_1H: 'Abandoned cart', CART_ABANDONED_24H: 'Abandoned cart', CART_ABANDONED_72H: 'Abandoned cart',
};
const CART_AGE = { CART_ABANDONED_1H: '1 hour', CART_ABANDONED_24H: '24 hours', CART_ABANDONED_72H: '72 hours' };
const STATUS = { Live: 'Live', Ended: 'Ended', Archived: 'Archived', AllUsed: 'All used' };
const PLAN = { MONTHLY: 'Monthly', ANNUAL: 'Yearly' };
const ITEMS_SHOWN = 3;

const short = (value, max = 100) => (value == null || value === '' ? null : String(value).slice(0, max));

/** "10%", "$5.00", "Free shipping": a promotion's discount in words. */
export function discountText(discount) {
    const free = discount?.freeShipping || discount?.shippingOption === 'Free' ? ' and free shipping' : '';
    switch (discount?.type) {
        case 'PERCENTAGE': return `${discount.percentage}%${free}`;
        case 'MEMBERSHIPS_PERCENTAGE': return `${discount.percentage}% off a membership`;
        case 'FLAT_RATE': return `${money(discount.money) || 'An amount'}${free}`;
        case 'FREE_SHIPPING': return 'Free shipping';
        case 'FREE_PRODUCTS': return `Free product${free}`;
        default: return null;
    }
}

/** The parts of a webhook the message shows. Null for a type nobody can choose. */
export function readEvent(payload, guildId) {
    const type = String(payload?.type || '');
    if (!EVENT_CATEGORY_MAP[type]) return null;
    const d = payload.data || {};
    const person = d.contribution?.supporter || d;
    const variant = d.subscription?.variant || null;
    const offers = Array.isArray(d.offers) ? d.offers : d.offer ? [{ ...d.offer, variant: { quantity: d.quantity } }] : [];
    const codes = Array.isArray(d.codes) ? d.codes.map((c) => c.code) : [d.code];
    const at = payload.createdAt || d.createdAt || null;
    return {
        id: payload.id ?? null, type, at, test: payload.testMode === true,
        name: short(person.username || d.nickname), alias: pseudonymFor(person.email || d.id, guildId),
        amount: variant?.amount || d.amounts?.total || null, plan: PLAN[variant?.interval] || null,
        message: type === 'DONATION' ? short(d.message, 500) : null,
        items: offers.map((o) => ({ name: short(o.name) || 'Product', quantity: Number(o.variant?.quantity) || 1 })),
        order: d.friendlyId ? String(d.friendlyId).slice(-4) : null,
        winners: Array.isArray(d.gifts) ? d.gifts.filter((g) => g.winner).map((g) => short(g.winner.username)) : [],
        endsAt: type === 'GIFT_DRAW_STARTED' && d.durationSeconds && at ? Math.floor(new Date(at).getTime() / 1000) + Number(d.durationSeconds) : null,
        promo: type.startsWith('PROMOTION_') ? { title: short(d.title), codes: codes.map((c) => short(c, 50)).filter(Boolean).slice(0, 5), discount: discountText(d.discount), status: STATUS[d.status] || null } : null,
        cartItems: Array.isArray(d.items) ? d.items.reduce((n, i) => n + (Number(i.quantity) || 0), 0) : 0,
    };
}

/** The message for an event from readEvent(). `cfg` is fourthwall_guild_config: whether names and amounts are shown, and the colour. */
export function eventEmbed(e, cfg) {
    const who = `**${cfg.show_customer_names && e.name ? sanitizeUserText(e.name) : e.alias}**`;
    const lines = [];
    const fields = [];
    const field = (name, value, inline = true) => { if (value) fields.push({ name, value: truncate(value), inline }); };

    switch (EVENT_CATEGORY_MAP[e.type]) {
        case 'orders': {
            lines.push(`From ${who}`);
            const items = e.items.slice(0, ITEMS_SHOWN).map((i) => `- ${sanitizeUserText(i.name)} \u00d7 ${i.quantity}`);
            if (e.items.length > ITEMS_SHOWN) items.push(`and ${e.items.length - ITEMS_SHOWN} more`);
            field('Items', items.join('\n'), false);
            break;
        }
        case 'donations': lines.push(`From ${who}`); field('Message', sanitizeUserText(e.message), false); break;
        case 'memberships': lines.push(who); field('Paid', e.plan); break;
        case 'giveaways':
            lines.push(sanitizeUserText(e.items[0]?.name || 'Giveaway'));
            if (e.endsAt) lines.push(`Ends <t:${e.endsAt}:R>`);
            if (e.type === 'GIFT_DRAW_ENDED') {
                const names = cfg.show_customer_names ? e.winners.filter(Boolean).map(sanitizeUserText).join(', ') : '';
                field('Winners', names || String(e.winners.length || 'None'), false);
            }
            break;
        case 'promotions':
            if (e.promo.title) lines.push(sanitizeUserText(e.promo.title));
            field(e.promo.codes.length > 1 ? 'Codes' : 'Code', e.promo.codes.map((c) => `\`${c.replace(/`/g, '')}\``).join(' '));
            field('Discount', e.promo.discount);
            field('Status', e.promo.status);
            break;
        case 'newsletter': lines.push('Somebody signed up for the shop\'s newsletter.'); break;
        case 'thank_you': lines.push(`To ${who}`); break;
        case 'cart_abandoned': lines.push(`${e.cartItems} ${e.cartItems === 1 ? 'item' : 'items'}, left alone for ${CART_AGE[e.type]}.`); break;
    }
    // An amount can say who bought what as well as a name does, so it has its own switch.
    if (cfg.show_amounts && EVENT_CATEGORY_MAP[e.type] !== 'giveaways') field(e.plan ? 'Price' : 'Total', money(e.amount));

    const at = e.at ? new Date(e.at) : new Date();
    const embed = new EmbedBuilder().setColor(parseHexColor(cfg.embed_color)).setTitle(TITLES[e.type]).setTimestamp(Number.isNaN(at.getTime()) ? new Date() : at);
    if (lines.length) embed.setDescription(lines.join('\n'));
    if (fields.length) embed.addFields(fields);
    const footer = [e.test ? 'Test from Fourthwall' : null, e.order ? `Order \u2026${e.order}` : null].filter(Boolean).join(' \u00b7 ');
    if (footer) embed.setFooter({ text: footer });
    return embed;
}
