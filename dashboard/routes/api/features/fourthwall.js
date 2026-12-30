import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import FourthwallManager from '../../../../core/fourthwall-manager.js';
import { CATEGORIES, webhooksOf } from '../../../../core/fourthwall-helpers.js';

const router = express.Router({ mergeParams: true });

// Auth + guild access already enforced by apiCheckAuth + apiCheckGuildAdmin middleware
// mounted in api/index.js before this router.

// ─── The server's own shops: orders, donations and memberships (fourthwall_connections) ──────
// Only settings and calls to Fourthwall happen here, so no bot is needed; the bot posts (core/fourthwall-manager.js).
const shops = new FourthwallManager(null);

/** A text or announcement channel of this server, by id. */
const textChannel = (req, id) => {
    const c = /^[0-9]{17,20}$/.test(String(id || '')) ? req.guildObject?.channels.cache.get(String(id)) : null;
    return c && (c.type === 0 || c.type === 5) ? c : null;
};
const failed = (res, err, what) => {
    if (err.fourthwall) return res.status(400).json({ error: err.message });
    logger.error(`[API fourthwall] ${what} failed`, { err: err.message });
    return res.status(500).json({ error: 'That could not be saved. Try again in a minute.' });
};
async function ownShop(req) {
    const [rows] = await pool.execute(`SELECT id, shop_handle FROM fourthwall_connections WHERE id = ? AND guild_id = ?`, [Number(req.params.id) || 0, req.params.guildId]);
    return rows[0] || null;
}

/**
 * GET /connections: the connected shops with where each kind of event goes, and the settings they share. Those are
 * saved through the generic settings route (feature-config/fourthwall, core/feature-config-spec.js).
 */
router.get('/connections', async (req, res) => {
    try {
        const { guildId } = req.params;
        const [rows] = await pool.execute(
            `SELECT id, shop_handle, shop_name, last_event_at, webhook_ids FROM fourthwall_connections WHERE guild_id = ? ORDER BY connected_at DESC`, [guildId]);
        const connections = [];
        for (const row of rows) {
            const [routes] = await pool.execute(`SELECT event_category, channel_id, enabled FROM fourthwall_event_routing WHERE connection_id = ?`, [row.id]);
            const at = (key) => { const r = routes.find((x) => x.event_category === key); return r && !Number(r.enabled) ? 'off' : r?.channel_id || 'default'; };
            connections.push({
                id: row.id, shop_handle: row.shop_handle, shop_name: row.shop_name, last_event_at: row.last_event_at,
                secret_refused: !!webhooksOf(row)[0]?.refusedAt,
                routing: Object.fromEntries(CATEGORIES.map((c) => [c.key, at(c.key)])),
            });
        }
        const cfg = await shops.getGuildConfig(guildId);
        res.json({
            connections, categories: CATEGORIES.map(({ key, label, hint = null }) => ({ key, label, hint })),
            config: { default_channel_id: cfg.default_channel_id, show_customer_names: !!cfg.show_customer_names, show_amounts: !!cfg.show_amounts, embed_color: cfg.embed_color },
        });
    } catch (err) {
        logger.error('[API fourthwall] list connections failed', { err: err.message });
        res.status(500).json({ error: 'Your shops could not be loaded.' });
    }
});

/** POST /connections { api_username, api_password, signing_secret }: connect a shop, or give a connected one a new login or secret. */
router.post('/connections', async (req, res) => {
    const value = (key) => String(req.body?.[key] ?? '').trim().slice(0, 255);
    const [apiUser, apiPass, signingSecret] = ['api_username', 'api_password', 'signing_secret'].map(value);
    if (!apiUser || !apiPass || !signingSecret) return res.status(400).json({ error: 'Fill in the API username, the API password and the signing secret.' });
    try {
        const shop = await shops.connectShop({ guildId: req.params.guildId, apiUser, apiPass, signingSecret, connectedBy: req.user?.id || 'dashboard' });
        res.json({ ok: true, shop_name: shop.shopName });
    } catch (err) {
        failed(res, err, 'connect');
    }
});

/** DELETE /connections/:id */
router.delete('/connections/:id', async (req, res) => {
    try {
        const shop = await ownShop(req);
        if (!shop) return res.status(404).json({ error: 'That shop is not connected to this server.' });
        await shops.disconnectShop({ guildId: req.params.guildId, shopHandle: shop.shop_handle });
        res.json({ ok: true });
    } catch (err) {
        failed(res, err, 'disconnect');
    }
});

/** PUT /connections/:id/routing { orders: 'default' | 'off' | <channel id>, ... } */
router.put('/connections/:id/routing', async (req, res) => {
    try {
        const shop = await ownShop(req);
        if (!shop) return res.status(404).json({ error: 'That shop is not connected to this server.' });
        const wanted = CATEGORIES.filter((c) => c.key in (req.body || {})).map((c) => ({ ...c, to: String(req.body[c.key]) }));
        const bad = wanted.find((c) => c.to !== 'default' && c.to !== 'off' && !textChannel(req, c.to));
        if (bad) return res.status(400).json({ error: `Pick a text channel of this server for ${bad.label.toLowerCase()}.` });
        for (const c of wanted) {
            await shops.setRouting({ guildId: req.params.guildId, connectionId: shop.id, category: c.key, channelId: /^[0-9]+$/.test(c.to) ? c.to : null, enabled: c.to !== 'off' });
        }
        res.json({ ok: true });
    } catch (err) {
        failed(res, err, 'routing');
    }
});

// ─── Shop-tracker subscriptions (v2 catalog tracker — migration 341) ─────────
// These manage the fourthwall_tracked_shops rows that drive the public-scraper-based
// catalog change notifications. Separate from the /connections endpoints above which
// manage merchant-authenticated webhook integrations (ptkn_).

const SHOP_HANDLE_RE = /^[a-z0-9-]{1,100}$/i;

router.get('/tracked', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            `SELECT id, shop_handle, shop_name, channel_id,
                    notify_new_products, notify_price_drops, notify_price_increases,
                    notify_sold_out, notify_restocked,
                    notify_variant_added, notify_variant_restocked, notify_variant_low_stock,
                    notify_variant_sold_out, notify_name_changed, notify_image_changed,
                    notify_product_renamed, notify_on_sale,
                    added_at, last_checked_at, last_error, consecutive_failures
               FROM fourthwall_tracked_shops WHERE guild_id = ?
               ORDER BY added_at DESC`,
            [req.guildObject.id]);
        res.json({ ok: true, subscriptions: rows });
    } catch (err) {
        logger.error('[API fourthwall] list tracked failed', { err: err.message });
        res.status(500).json({ error: 'Could not load tracked shops.' });
    }
});

router.post('/tracked', async (req, res) => {
    const shopHandle = String(req.body?.shop_handle ?? '').trim().toLowerCase();
    const channelId = String(req.body?.channel_id ?? '').trim();
    if (!SHOP_HANDLE_RE.test(shopHandle)) return res.status(400).json({ error: 'Invalid shop handle.' });
    if (!/^[0-9]{17,20}$/.test(channelId)) return res.status(400).json({ error: 'Pick a valid channel.' });
    const ch = req.guildObject.channels.cache.get(channelId);
    if (!ch) return res.status(400).json({ error: 'No such channel in this server.' });
    try {
        await pool.execute(
            `INSERT INTO fourthwall_tracked_shops (guild_id, shop_handle, channel_id, added_by)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE added_by = VALUES(added_by)`,
            [req.guildObject.id, shopHandle, channelId, req.user?.id || null]);
        res.json({ ok: true });
    } catch (err) {
        logger.error('[API fourthwall] add tracked failed', { err: err.message });
        res.status(500).json({ error: 'Could not add the subscription.' });
    }
});

router.put('/tracked/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'Bad id.' });
    const b = req.body || {};
    const BOOL_FIELDS = [
        'notify_new_products', 'notify_price_drops', 'notify_price_increases',
        'notify_sold_out', 'notify_restocked',
        'notify_variant_added', 'notify_variant_restocked', 'notify_variant_low_stock',
        'notify_variant_sold_out', 'notify_name_changed', 'notify_image_changed',
        'notify_product_renamed', 'notify_on_sale',
    ];
    const updates = [];
    const params = [];
    for (const f of BOOL_FIELDS) {
        if (f in b) { updates.push(`${f} = ?`); params.push(b[f] ? 1 : 0); }
    }
    if (b.channel_id && /^[0-9]{17,20}$/.test(String(b.channel_id)) && req.guildObject.channels.cache.has(String(b.channel_id))) {
        updates.push('channel_id = ?'); params.push(String(b.channel_id));
    }
    if (!updates.length) return res.status(400).json({ error: 'Nothing to update.' });
    params.push(id, req.guildObject.id);
    try {
        const [r] = await pool.execute(
            `UPDATE fourthwall_tracked_shops SET ${updates.join(', ')} WHERE id = ? AND guild_id = ?`,
            params);
        res.json({ ok: true, updated: r.affectedRows > 0 });
    } catch (err) {
        logger.error('[API fourthwall] update tracked failed', { err: err.message });
        res.status(500).json({ error: 'Could not update the subscription.' });
    }
});

router.delete('/tracked/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: 'Bad id.' });
    try {
        const [r] = await pool.execute(
            `DELETE FROM fourthwall_tracked_shops WHERE id = ? AND guild_id = ?`,
            [id, req.guildObject.id]);
        res.json({ ok: true, removed: r.affectedRows > 0 });
    } catch (err) {
        logger.error('[API fourthwall] delete tracked failed', { err: err.message });
        res.status(500).json({ error: 'Could not remove.' });
    }
});

export default router;

