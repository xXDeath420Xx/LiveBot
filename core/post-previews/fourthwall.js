/*
 * Fourthwall: an order in the server's own shop, and news of a shop it tracks (`id`: the tracked shop). Orders are not kept, so the order is
 * always an example; a tracked shop is shown with its newest product.
 */
import pool from '../../utils/db.js';
import { buildEventEmbed } from '../fourthwall-shop-tracker.js';
import { eventEmbed, readEvent } from '../fourthwall-events.js';

const ORDER = {
    type: 'ORDER_PLACED',
    data: { username: 'Alex', email: 'example@example.com', friendlyId: 'EX-1234', amounts: { total: { value: 42, currency: 'USD' } }, offers: [{ name: 'Example hoodie', variant: { quantity: 1 } }, { name: 'Example mug', variant: { quantity: 2 } }] },
};

/** An order in the server's own shop. */
export default {
    async settings({ guild, form }) {
        const [[saved]] = await pool.execute('SELECT * FROM fourthwall_guild_config WHERE guild_id = ?', [guild.id]);
        const [[{ n }]] = await pool.execute('SELECT COUNT(*) AS n FROM fourthwall_connections WHERE guild_id = ?', [guild.id]);
        return {
            connected: Number(n) > 0, channelId: form.id('default_channel_id', saved?.default_channel_id),
            show_customer_names: form.on('show_customer_names', saved?.show_customer_names), show_amounts: form.on('show_amounts', saved ? saved.show_amounts : true), embed_color: form.text('embed_color', saved?.embed_color, 7),
        };
    },
    channel: (s) => s.channelId,
    next: async (s) => (s.connected ? 'when somebody orders in your shop' : { missing: ['connect your shop'] }),
    build: async (s, { guild }) => ({ message: { embeds: [eventEmbed(readEvent(ORDER, guild.id), s)] }, example: 'somebody called Alex ordered three things' }),
};

// What a change of the product is called there, and what else the post needs to show it.
const KINDS = [
    ['notify_new_products', 'new_product', {}],
    ['notify_price_drops', 'price_drop', { oldPrice: { display: 'the old price' }, newPrice: { display: 'the new price' } }],
    ['notify_sold_out', 'sold_out', {}],
    ['notify_restocked', 'restocked', {}],
    ['notify_price_increases', 'price_increase', { oldPrice: { display: 'the old price' }, newPrice: { display: 'the new price' } }],
];

/** News of a tracked shop: the first kinds that are ticked. */
export const shop = {
    async settings({ guild, form, id }) {
        const [[row]] = await pool.execute('SELECT * FROM fourthwall_tracked_shops WHERE id = ? AND guild_id = ?', [id, guild.id]);
        if (!row) return null;
        const flags = Object.keys(row).filter((k) => k.startsWith('notify_'));
        return { row, channelId: form.id('channel_id', row.channel_id), any: flags.some((k) => form.on(k, row[k])), kinds: KINDS.filter(([flag]) => form.on(flag, row[flag])) };
    },
    channel: (s) => s.channelId,
    next: async (s) => (s.any ? `when something you ticked changes in ${s.row.shop_name || s.row.shop_handle}` : { missing: ['tick what to post'] }),
    async build(s) {
        const { shop_handle: handle, shop_name: name } = s.row;
        const kinds = s.kinds.length ? s.kinds : KINDS.slice(0, 1);
        const [[last]] = await pool.execute("SELECT * FROM fourthwall_tracked_products WHERE shop_handle = ? AND last_status <> 'removed' ORDER BY first_seen_at DESC LIMIT 1", [handle]);
        const product = last
            ? { slug: last.slug, name: last.name, image: last.image_url, price: last.price_minor_units == null ? null : { amount: last.price_minor_units, currency: last.currency } }
            : { slug: 'example', name: 'Example hoodie', image: null, price: { display: '$42.00' } };
        const [message, ...more] = kinds.slice(0, 3).map(([, type, extra]) => ({ embeds: [buildEventEmbed(handle, name, { type, product, ...extra })] }));
        return { message, more, ...(last ? { from: `the newest product of ${name || handle}` } : { example: 'no product of this shop is known yet' }) };
    },
};
