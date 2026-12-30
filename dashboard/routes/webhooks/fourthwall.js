/*
 * Fourthwall's webhooks (https://docs.fourthwall.com/webhooks/signature-verification): POST /webhooks/fourthwall/<token>,
 * where the token says which connection it is. The body is signed with the shop's own secret, which the shop's owner
 * copied to us; X-Fourthwall-Hmac-SHA256 is base64. Any 2xx within 5 seconds counts as delivered, 410 makes Fourthwall
 * delete the webhook, anything else is tried again up to four times in about four hours.
 */
import express from 'express';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { verifyHmac } from '../../../utils/fourthwall-api.js';
import botManager from '../../../core/bot-manager.js';
import { decryptStr } from '../../../core/fourthwall-manager.js';
import { webhooksOf } from '../../../core/fourthwall-helpers.js';
import { readEvent } from '../../../core/fourthwall-events.js';

const router = express.Router();

router.post('/:token', express.raw({ type: '*/*', limit: '1mb' }), async (req, res) => {
    let conn;
    try {
        const [rows] = await pool.execute(`SELECT * FROM fourthwall_connections WHERE connection_token = ?`, [req.params.token]);
        conn = rows[0];
    } catch (err) {
        logger.error('[FW Webhook] db lookup failed', { err: err.message });
        return res.status(500).end();
    }
    if (!conn) return res.status(410).end();

    const secret = decryptStr(conn.webhook_secret);
    if (!secret) return res.status(503).end();
    const signature = req.get('X-Fourthwall-Hmac-SHA256');
    const hooks = webhooksOf(conn);
    if (!verifyHmac(req.body, signature, secret)) {
        // A wrong secret looks like silence in Discord, so the page says it until an event fits again.
        if (signature && hooks[0] && !hooks[0].refusedAt) {
            logger.warn('[FW Webhook] the event does not fit the saved signing secret', { connectionId: conn.id });
            await saveHooks(conn.id, [{ ...hooks[0], refusedAt: Date.now() }]);
        }
        return res.status(401).end();
    }

    let payload;
    try {
        payload = JSON.parse(req.body.toString('utf8'));
    } catch (err) {
        logger.warn('[FW Webhook] bad json', { err: err.message });
        return res.status(400).end();
    }
    const eventId = String(payload.id || '').slice(0, 100);
    const event = readEvent(payload, conn.guild_id);
    if (!eventId) return res.status(400).end();

    try {
        const [seen] = await pool.execute(
            `INSERT IGNORE INTO fourthwall_seen_events (event_id, connection_id, event_type) VALUES (?, ?, ?)`,
            [eventId, conn.id, String(payload.type || '').slice(0, 100)]
        );
        if (seen.affectedRows === 0) return res.status(204).end();
        await pool.execute(`UPDATE fourthwall_connections SET last_event_at = NOW() WHERE id = ?`, [conn.id]);
    } catch (err) {
        logger.error('[FW Webhook] dedupe insert failed', { err: err.message });
        return res.status(500).end();
    }
    if (hooks[0]?.refusedAt) await saveHooks(conn.id, [{ id: hooks[0].id }]);
    res.status(204).end();

    // Stream bot tip events (core/stream-bot) for streamers who added this server's Fourthwall as a tip source.
    // "Send test notification" on Fourthwall is no money.
    if (payload.testMode !== true) import('../../../core/stream-bot/index.js').then(({ onTip }) => onTip('fourthwall', payload, conn.guild_id)).catch(() => {});
    if (event) setImmediate(() => { void deliver(event, { id: conn.id, guild_id: conn.guild_id }); });
});

async function saveHooks(connectionId, hooks) {
    await pool.execute(`UPDATE fourthwall_connections SET webhook_ids = ? WHERE id = ?`, [JSON.stringify(hooks), connectionId])
        .catch((err) => logger.debug('[FW Webhook] state not saved', { err: err.message }));
}

/** Hand the event to the server's bot; while that is offline it waits (jobs/fourthwall-cleanup.js). */
async function deliver(event, conn) {
    const client = botManager.getClientForGuild(conn.guild_id);
    if (!client?.fourthwallManager) {
        logger.warn('[FW Webhook] no client/manager for guild', { guildId: conn.guild_id });
        await pool.execute(
            `INSERT INTO fourthwall_undelivered_events (connection_id, event_id, event_type, payload) VALUES (?, ?, ?, ?)`,
            [conn.id, String(event.id).slice(0, 100), event.type, JSON.stringify(event)]
        ).catch(e => logger.error('[FW Webhook] undelivered insert failed', { err: e.message }));
        return;
    }
    try {
        await client.fourthwallManager.handleEvent(event, conn);
    } catch (err) {
        logger.error('[FW Webhook] handleEvent threw', { err: err.message, stack: err.stack, eventType: event.type, connectionId: conn.id });
    }
}

export default router;
