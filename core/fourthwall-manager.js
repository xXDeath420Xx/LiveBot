import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import encryption from '../utils/encryption.js';
import { platformClient } from '../utils/fourthwall-api.js';
import { ALL_EVENT_TYPES, CATEGORIES, EVENT_CATEGORY_MAP, generateConnectionToken, shopHandleOf, webhooksOf } from './fourthwall-helpers.js';
import { eventEmbed } from './fourthwall-events.js';
import { channelIn } from '../utils/guild-channel.js';

const siteUrl = () => (process.env.FOURTHWALL_WEBHOOK_BASE_URL || process.env.DASHBOARD_URL || 'https://certifriedmultitool.com').replace(/\/+$/, '');

function encryptStr(value) {
    return JSON.stringify(encryption.encrypt(value));
}
function decryptStr(value) {
    if (!value) return null;
    try {
        return encryption.decrypt(JSON.parse(value));
    } catch (err) {
        logger.error('[FW Manager] Failed to decrypt', { err: err.message });
        return null;
    }
}

export default class FourthwallManager {
    /** @param client the bot that posts; null where only settings are needed (the dashboard). @param api utils/fourthwall-api.js platformClient */
    constructor(client, { api = platformClient } = {}) {
        this.client = client;
        this.api = api;
    }

    // ── Connection lifecycle ─────────────────────────────────────────────────

    /**
     * Connect the shop an API login belongs to, or save a new login and signing secret for one that is connected
     * already. The API makes the webhook but never tells the signing secret (docs: "Creating a Webhook"), so the owner
     * copies that from the same settings page. A failure throws a sentence for people, marked `fourthwall`.
     */
    async connectShop({ guildId, apiUser, apiPass, signingSecret, storefrontToken = null, connectedBy }) {
        const platform = this.api(apiUser, apiPass);
        const shop = await platform.getShop();
        const handle = shopHandleOf(shop.domain) || shopHandleOf(shop.publicDomain) || String(shop.domain || shop.id || '').slice(0, 100);
        if (!handle) throw Object.assign(new Error('Fourthwall did not say which shop this login is for. Try again in a minute.'), { fourthwall: true });

        const old = await this.getConnection(guildId, handle);
        const token = old?.connection_token || generateConnectionToken();
        let id = old?.id;
        if (!old) {
            // The row comes first: an event that finds no row makes Fourthwall delete the webhook again (410).
            const [insert] = await pool.execute(
                `INSERT INTO fourthwall_connections (guild_id, shop_handle, api_username, api_password, connection_token, connected_by)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [guildId, handle, encryptStr(apiUser), encryptStr(apiPass), token, connectedBy]
            );
            id = insert.insertId;
        }
        let webhook;
        try {
            webhook = await platform.createWebhook({ url: `${siteUrl()}/webhooks/fourthwall/${token}`, allowedTypes: ALL_EVENT_TYPES });
        } catch (err) {
            if (!old) await pool.execute('DELETE FROM fourthwall_connections WHERE id = ?', [id]);
            throw err;
        }
        await pool.execute(
            `UPDATE fourthwall_connections SET shop_name = ?, shop_id = ?, api_username = ?, api_password = ?, storefront_token = ?, webhook_secret = ?, webhook_ids = ? WHERE id = ?`,
            [shop.name || handle, shop.id || null, encryptStr(apiUser), encryptStr(apiPass), storefrontToken || old?.storefront_token || null, encryptStr(signingSecret), JSON.stringify([{ id: webhook.id }]), id]
        );
        for (const w of webhooksOf(old)) await platform.deleteWebhook(w.id).catch((err) => logger.debug('[FW Manager] old webhook stays', { err: err.message }));
        for (const c of CATEGORIES) {
            await pool.execute(`INSERT IGNORE INTO fourthwall_event_routing (connection_id, event_category, enabled) VALUES (?, ?, ?)`, [id, c.key, c.on ? 1 : 0]);
        }
        return { connectionId: id, shopHandle: handle, shopName: shop.name || handle };
    }

    async disconnectShop({ guildId, shopHandle }) {
        const conn = await this.getConnection(guildId, shopHandle);
        if (!conn) throw Object.assign(new Error('That shop is not connected to this server.'), { fourthwall: true });

        const platform = this.platformForConnection(conn);
        for (const w of webhooksOf(conn)) {
            try {
                await platform.deleteWebhook(w.id);
            } catch (err) {
                if (err.status === 404) continue;
                // jobs/fourthwall-cleanup.js tries again. The receiver also answers 410 from now on, which removes it too.
                await pool.execute(
                    `INSERT INTO fourthwall_orphan_webhooks (connection_id, webhook_id, api_username, api_password)
                     VALUES (?, ?, ?, ?)`,
                    [conn.id, w.id, conn.api_username, conn.api_password]
                );
                logger.warn('[FW Manager] webhook delete failed, trying again later', { id: w.id, err: err.message });
            }
        }

        await pool.execute(`DELETE FROM fourthwall_connections WHERE id = ?`, [conn.id]);
        return { shopName: conn.shop_name || conn.shop_handle };
    }

    async listConnections(guildId) {
        const [rows] = await pool.execute(
            `SELECT id, shop_handle, shop_name, last_event_at, connected_at
             FROM fourthwall_connections WHERE guild_id = ? ORDER BY connected_at DESC`,
            [guildId]
        );
        return rows;
    }

    async getConnection(guildId, shopHandle) {
        const [rows] = await pool.execute(
            `SELECT * FROM fourthwall_connections WHERE guild_id = ? AND shop_handle = ?`,
            [guildId, shopHandle]
        );
        return rows[0] || null;
    }

    async getConnectionById(id) {
        const [rows] = await pool.execute(
            `SELECT * FROM fourthwall_connections WHERE id = ?`, [id]
        );
        return rows[0] || null;
    }

    platformForConnection(conn) {
        const user = decryptStr(conn.api_username);
        const pass = decryptStr(conn.api_password);
        return this.api(user, pass);
    }

    // ── Routing ─────────────────────────────────────────────────────────────

    /** guildId: the server that owns the connection; a connection number of another server is refused. */
    async setRouting({ guildId, connectionId, category, channelId, enabled }) {
        const [[own]] = await pool.execute('SELECT id FROM fourthwall_connections WHERE id = ? AND guild_id = ?', [connectionId, guildId]);
        if (!own) throw new Error('Shop not connected to this guild');
        await pool.execute(
            `INSERT INTO fourthwall_event_routing (connection_id, event_category, channel_id, enabled)
             VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE channel_id = VALUES(channel_id), enabled = VALUES(enabled)`,
            [connectionId, category, channelId || null, enabled ? 1 : 0]
        );
    }

    async getRouting(connectionId, category) {
        const [rows] = await pool.execute(
            `SELECT channel_id, enabled FROM fourthwall_event_routing
             WHERE connection_id = ? AND event_category = ?`,
            [connectionId, category]
        );
        return rows[0] || null;
    }

    async getGuildConfig(guildId) {
        const [rows] = await pool.execute(
            `SELECT * FROM fourthwall_guild_config WHERE guild_id = ?`, [guildId]
        );
        return rows[0] || {
            guild_id: guildId, default_channel_id: null,
            show_customer_names: 0, show_amounts: 1, embed_color: '#FF6B35'
        };
    }

    async setGuildConfig(guildId, patch) {
        const current = await this.getGuildConfig(guildId);
        const next = { ...current, ...patch };
        await pool.execute(
            `INSERT INTO fourthwall_guild_config
                (guild_id, default_channel_id, show_customer_names, show_amounts, embed_color)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                default_channel_id = VALUES(default_channel_id),
                show_customer_names = VALUES(show_customer_names),
                show_amounts = VALUES(show_amounts),
                embed_color = VALUES(embed_color)`,
            [
                guildId, next.default_channel_id,
                next.show_customer_names ? 1 : 0,
                next.show_amounts ? 1 : 0,
                next.embed_color
            ]
        );
    }

    async resolveChannelId(connection, category) {
        const route = await this.getRouting(connection.id, category);
        if (route && route.enabled && route.channel_id) return route.channel_id;
        if (route && !route.enabled) return null; // explicitly off
        const cfg = await this.getGuildConfig(connection.guild_id);
        return cfg.default_channel_id || null;
    }

    // ── Event handling ──────────────────────────────────────────────────────

    /** Post one event (core/fourthwall-events.js readEvent) in the channel the server chose for its kind. */
    async handleEvent(event, connection) {
        const category = EVENT_CATEGORY_MAP[event?.type];
        const channelId = category ? await this.resolveChannelId(connection, category) : null;
        if (!channelId) return;

        const channel = await channelIn(this.client, connection.guild_id, channelId);
        if (!channel) {
            logger.warn('[FW Manager] channel not fetchable', { channelId, category });
            return;
        }
        const cfg = await this.getGuildConfig(connection.guild_id);
        await channel.send({ embeds: [eventEmbed(event, cfg)], allowedMentions: { parse: [] } }).catch(err => {
            logger.error('[FW Manager] send failed', { channelId, err: err.message });
        });
    }
}

export { decryptStr };
