/**
 * Throne webhook receiver — Phase 2 production.
 *
 * Per the Throne help-centre contract (see memory [[reference-throne-webhook-contract]]):
 *   signature    core/throne-signature.js
 *   SLA          respond 2xx within 10 s
 *   event types  gift_purchased, contribution_purchased, gift_crowdfunded
 *
 * Mounted BEFORE the global body parser (same pattern as Fourthwall / Kick / Twitch EventSub)
 * because the signature covers the raw request bytes — re-serialised JSON is not
 * byte-faithful. express.raw with wildcard content-type preserves them.
 *
 * Subscriptions with purpose='probe' bypass signature verification and only capture the raw
 * delivery into throne_webhook_events — used for format discovery before cutting over. Promoting
 * a subscription to purpose='production' turns on verification + dispatch.
 *
 * Throne signs for every account with the same key, so a URL made for one creator posts only that creator's gifts. A gift for another
 * name is kept (throne_webhook_events.error = OTHER_CREATOR) and shown on the server's Throne page, where an admin accepts the name,
 * for example after the creator renamed the account, or leaves the gift out (dashboard/routes/api/features/throne.js). It also stands in
 * the overview's "needs attention" list (core/settings-agreement.js), and the first one of a name is a line in the server's log.
 */
import express from 'express';
import crypto from 'node:crypto';
import pool from '../../../utils/db.js';
import logger from '../../../utils/logger.js';
import { channelIn } from '../../../utils/guild-channel.js';
import botManager from '../../../core/bot-manager.js';
import {
    fetchThroneProfile,
    formatPrice,
    centsToDollars,
    normalizeThroneUsername,
} from '../../../utils/scrapers/throne-scraper.js';
import { cacheProfileAndWishlist } from '../../../core/throne-manager.js';
import { logFeatureEvent } from '../../../core/feature-log.js';
import { scheduleRecheck } from '../../../core/perm-drift-recheck.js';
import { throneProblem, throneKeyLoaded, SIGNATURE_HEADER } from '../../../core/throne-signature.js';

const router = express.Router();
const LOG = '[ThroneWebhook]';
export const OTHER_CREATOR = 'other_creator';

// ─── helpers ────────────────────────────────────────────────────

function headersAsPlainObject(req) {
    const h = {};
    for (const [k, v] of Object.entries(req.headers)) {
        h[String(k).toLowerCase()] = Array.isArray(v) ? v.join(',') : String(v);
    }
    return h;
}

/** Convert a Throne webhook `gift_purchased` payload into the gift shape existing
 *  core/throne-manager.js `postGiftNotifications` already consumes. Field names mirror the
 *  REST-sourced shape in utils/scrapers/throne-scraper.js (fetchThroneGiftHistory) so the two
 *  paths share the same embed builder.
 */
function adaptGiftPurchased(d, eventId) {
    const amountCents = Number(d.price) || null;
    const currency = d.currency || 'USD';
    const anon = !d.gifter_username || /^anonymous$/i.test(String(d.gifter_username).trim());
    return {
        id: `wh:${eventId}`,
        name: d.item_name || 'Unknown item',
        purchasedAt: new Date(),
        status: 'Purchased',
        isComplete: null,
        isDigital: null,
        isCrowdfunded: false,
        imageUrl: d.item_thumbnail_url || null,
        link: null,
        totalFormatted: amountCents != null ? formatPrice(amountCents, currency) : null,
        currency,
        totalCents: amountCents,
        gifters: [{
            username: anon ? 'Anonymous' : d.gifter_username,
            imageUrl: null,
            message: d.message || null,
            amountCents,
            amountFormatted: amountCents != null ? formatPrice(amountCents, currency) : null,
        }],
        contributorCount: 1,
    };
}

/** `gift_crowdfunded` → same embed path as gift_purchased, but the payload omits
 *  gifter_username / message by design (anonymous crowdfund aggregate). */
function adaptGiftCrowdfunded(d, eventId) {
    const amountCents = Number(d.price) || null;
    const currency = d.currency || 'USD';
    return {
        id: `wh:${eventId}`,
        name: d.item_name || 'Unknown item',
        purchasedAt: new Date(),
        status: 'Crowdfunded',
        isComplete: null,
        isDigital: null,
        isCrowdfunded: true,
        imageUrl: d.item_thumbnail_url || null,
        link: null,
        totalFormatted: amountCents != null ? formatPrice(amountCents, currency) : null,
        currency,
        totalCents: amountCents,
        gifters: [],
        contributorCount: 0,
    };
}

/** `contribution_purchased` → the shape `postContributionNotifications` consumes. */
function adaptContribution(d, eventId) {
    const amountCents = Number(d.amount) || null;
    const currency = d.currency || 'USD';
    const anon = !d.gifter_username || /^anonymous$/i.test(String(d.gifter_username).trim());
    return {
        id: `wh:${eventId}`,
        name: d.item_name || 'Unknown item',
        previousContributorCount: 0,       // webhook payload does not include running count — manager tolerates 0
        contributorCount: 1,
        totalFormatted: amountCents != null ? formatPrice(amountCents, currency) : null,
        status: 'Crowdfunded',
        imageUrl: d.item_thumbnail_url || null,
        gifters: [{
            username: anon ? 'Anonymous' : d.gifter_username,
            imageUrl: null,
            message: d.message || null,
            amountCents,
            amountFormatted: amountCents != null ? formatPrice(amountCents, currency) : null,
        }],
    };
}

/** Visibility gate — never post data the creator has chosen to hide on Throne itself. */
async function creatorVisibilityAllowsGiftPost(username) {
    try {
        const [rows] = await pool.execute(
            'SELECT show_previous_gifts FROM throne_cached_profiles WHERE throne_username = ?',
            [username]);
        return rows[0]?.show_previous_gifts !== 0;   // 1 or null = visible; 0 = hidden
    } catch { return true; /* best effort — do not fail-close on a DB blip */ }
}

/** Pre-populate throne_seen_gifts so the next 2-min REST cycle does not emit a duplicate
 *  notification for the same gift. The REST path keys dedup on gift_id. */
async function markGiftSeen(username, giftId, giftName, status, isCrowdfunded, contributorCount) {
    try {
        await pool.execute(
            `INSERT INTO throne_seen_gifts (throne_username, gift_id, gift_name, status, is_crowdfunded, contributor_count)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE status = VALUES(status), contributor_count = VALUES(contributor_count)`,
            [username, String(giftId), giftName ? String(giftName).slice(0, 255) : null,
             status || null, isCrowdfunded ? 1 : 0, Number(contributorCount) || 0],
        );
    } catch (err) {
        logger.warn(`${LOG} markGiftSeen failed`, { username, giftId, err: err.message });
    }
}

/** A URL without a name takes the gifts of every account. */
const isFor = (sub, username) => !String(sub.throne_username || '').trim() || normalizeThroneUsername(sub.throne_username) === normalizeThroneUsername(username);

/** Dispatch a verified webhook event to the right notification path. target and at: the channel and the time of a gift that was kept. */
export async function dispatchEvent(sub, event, eventId, { target = null, at = null } = {}) {
    const d = event?.data || {};
    const username = d.creator_username;
    if (!username) {
        logger.warn(`${LOG} event missing creator_username`, { eventId, type: event.event_type });
        return { posted: false, reason: 'no_creator_username' };
    }

    if (!isFor(sub, username)) {
        logger.info(`${LOG} gift for another Throne account kept, not posted`, { eventId, subId: sub.id });
        return { posted: false, reason: OTHER_CREATOR };
    }

    const allowed = await creatorVisibilityAllowsGiftPost(username);
    if (!allowed) {
        logger.info(`${LOG} ${username} hides previous gifts on Throne — skipping webhook post`, { eventId });
        return { posted: false, reason: 'creator_hides_previous_gifts' };
    }

    const channel = target || await findChannelForSub(sub);
    if (!channel) {
        logger.warn(`${LOG} channel not reachable`, { subId: sub.id, guildId: sub.guild_id, channelId: sub.channel_id });
        return { posted: false, reason: 'channel_unreachable' };
    }

    // Lazy-load the manager posters so we don't pull the whole import graph on module init.
    const mgr = await import('../../../core/throne-manager.js');

    switch (event.event_type) {
        case 'gift_purchased': {
            const gift = { ...adaptGiftPurchased(d, eventId), ...(at ? { purchasedAt: at } : {}) };
            await mgr.postGiftNotifications(channel, username, [gift]);
            await markGiftSeen(username, gift.id, gift.name, gift.status, gift.isCrowdfunded, gift.contributorCount);
            scheduleRestResync(username);
            return { posted: true, reason: 'gift_purchased' };
        }
        case 'gift_crowdfunded': {
            const gift = { ...adaptGiftCrowdfunded(d, eventId), ...(at ? { purchasedAt: at } : {}) };
            await mgr.postGiftNotifications(channel, username, [gift]);
            await markGiftSeen(username, gift.id, gift.name, gift.status, gift.isCrowdfunded, gift.contributorCount);
            scheduleRestResync(username);
            return { posted: true, reason: 'gift_crowdfunded' };
        }
        case 'contribution_purchased': {
            const upd = adaptContribution(d, eventId);
            await mgr.postContributionNotifications(channel, username, [upd]);
            scheduleRestResync(username);
            return { posted: true, reason: 'contribution_purchased' };
        }
        default:
            logger.warn(`${LOG} unknown event_type — captured but not dispatched`, { eventId, type: event.event_type });
            return { posted: false, reason: 'unknown_event_type' };
    }
}

/** A gift waits for an admin: on the overview within seconds, and once for each name in the server's log. */
async function tellWaiting(sub, event, eventRowId) {
    scheduleRecheck(sub.guild_id, { reason: 'a Throne gift waits' });
    const name = normalizeThroneUsername(event.data.creator_username);
    const [before] = await pool.query('SELECT body FROM throne_webhook_events WHERE subscription_id = ? AND id < ? AND error LIKE ?', [sub.id, eventRowId, `${OTHER_CREATOR}%`]);
    const known = before.some((r) => { try { return normalizeThroneUsername(JSON.parse(r.body).data.creator_username) === name; } catch { return false; } });
    if (known) return;
    void logFeatureEvent(() => botManager.getClientForGuild(sub.guild_id)?.guilds.cache.get(sub.guild_id), 'system.throneGiftWaiting', () => ({
        title: 'A Throne gift is waiting',
        description: `A gift for ${name} arrived at the address of ${sub.throne_username}. It is posted once an admin accepts the name on the dashboard, under Throne wishlists, Instant gift alerts.`.replace(/([_*~`|])/g, '\\$1'),
    }));
}

async function findChannelForSub(sub) {
    try {
        return await channelIn(botManager.getClientForGuild(sub.guild_id), sub.guild_id, sub.channel_id);
    } catch { return null; }
}

/** Fire-and-forget: refresh the creator's cached wishlist + profile so the 2-min REST cycle
 *  sees the state the webhook event implies (new purchase → item possibly out of stock,
 *  contribution → funding % moved). The REST manager handles its own locks + rate limiting.
 */
function scheduleRestResync(username) {
    setImmediate(() => {
        cacheProfileAndWishlist(username, { force: true })
            .catch(err => logger.warn(`${LOG} resync failed for ${username}`, { err: err.message }));
    });
}

// ─── routes ─────────────────────────────────────────────────────

router.post(
    '/:token',
    express.raw({ type: '*/*', limit: '2mb' }),
    async (req, res) => {
        const { token } = req.params;
        const headersObj = headersAsPlainObject(req);
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || '');
        const bodyText = rawBody.toString('utf8');
        const rawSha256 = crypto.createHash('sha256').update(rawBody).digest('hex');
        const sigHex = headersObj[SIGNATURE_HEADER];

        // 1. Subscription lookup
        let sub;
        try {
            const [rows] = await pool.execute(
                `SELECT id, guild_id, channel_id, throne_username, secret, enabled, purpose
                   FROM throne_webhook_subscriptions WHERE token = ?`,
                [token]);
            sub = rows[0];
        } catch (err) {
            logger.error(`${LOG} subscription lookup failed`, { err: err.message });
            return res.status(500).end();
        }
        if (!sub || !sub.enabled) return res.status(404).end();

        // 2. Production-mode verification. Probe mode logs + stores but does not verify.
        if (sub.purpose === 'production') {
            const rejectedReason = throneProblem(rawBody, headersObj);
            if (rejectedReason) {
                logger.warn(`${LOG} production delivery rejected`, {
                    subId: sub.id, reason: rejectedReason, sigPrefix: sigHex ? sigHex.slice(0, 16) : null,
                });
                return res.status(401).end();
            }
        }

        // 3. Parse JSON (best effort). Probe mode still stores the raw body for later inspection
        // when the body is malformed.
        let event = null;
        let jsonErr = null;
        try { event = JSON.parse(bodyText); } catch (e) { jsonErr = e.message; }
        const eventType = event?.event_type || null;
        const eventId = event?.event_id || null;

        // 4. Idempotent store. The UNIQUE(subscription_id, raw_sha256) collides on retries; the
        // insertId on first write lets the Discord forward reference the stored row.
        let eventRowId = null, isNew = false;
        try {
            const [ins] = await pool.execute(
                `INSERT INTO throne_webhook_events
                 (subscription_id, event_type, event_id, signature_header, signature_value,
                  headers, body, raw_sha256)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE id = LAST_INSERT_ID(id)`,
                [
                    sub.id,
                    eventType ? String(eventType).slice(0, 100) : null,
                    eventId ? String(eventId).slice(0, 100) : null,
                    sigHex ? SIGNATURE_HEADER : null,
                    sigHex ? String(sigHex).slice(0, 32) : null,          // never log full sig per Throne's security guidance
                    JSON.stringify(headersObj),
                    bodyText.slice(0, 1024 * 1024),
                    rawSha256,
                ],
            );
            eventRowId = ins.insertId || null;
            isNew = ins.affectedRows === 1;   // Throne sent it again: 0 or 2
        } catch (err) {
            logger.error(`${LOG} event insert failed`, { err: err.message, subId: sub.id });
            // Still ACK so Throne doesn't retry.
        }

        // 5. Touch subscription counters
        pool.execute(
            `UPDATE throne_webhook_subscriptions SET last_event_at = CURRENT_TIMESTAMP,
             event_count = event_count + 1 WHERE id = ?`,
            [sub.id]).catch(() => {});

        // 6. ACK fast (10 s SLA from Throne)
        res.status(200).json({ ok: true, received: true, eventId });

        // 7. Process async — dispatch (production) or probe-forward to Discord
        setImmediate(async () => {
            if (sub.purpose === 'production' && event && eventType) {
                // Stream bot tip events (core/stream-bot), keyed by the creator's Throne username.
                import('../../../core/stream-bot/index.js')
                    .then(({ onTip }) => onTip('throne', event, String(event?.data?.creator_username || '').toLowerCase()))
                    .catch(() => {});
                try {
                    const result = await dispatchEvent(sub, event, eventId);
                    await pool.execute(
                        `UPDATE throne_webhook_events SET posted_discord = ?, processed_at = CURRENT_TIMESTAMP, error = ? WHERE id = ?`,
                        [result.posted ? 1 : 0, result.reason === OTHER_CREATOR ? OTHER_CREATOR : null, eventRowId])
                        .catch((err) => logger.warn(`${LOG} result not saved`, { eventRowId, reason: result.reason, err: err.message }));
                    if (result.reason === OTHER_CREATOR && isNew) await tellWaiting(sub, event, eventRowId);
                } catch (err) {
                    logger.error(`${LOG} dispatch failed`, { err: err.message, stack: err.stack, eventId, type: eventType });
                    if (eventRowId) {
                        pool.execute(`UPDATE throne_webhook_events SET error = ? WHERE id = ?`,
                            [String(err.message).slice(0, 500), eventRowId]).catch(() => {});
                    }
                }
            } else {
                // Probe mode (or unverified / unparsed in production, though we already 401'd those).
                try {
                    const channel = await findChannelForSub(sub);
                    if (!channel) return;
                    const bodyPreview = bodyText.length > 1000 ? bodyText.slice(0, 1000) + '\n…(truncated)' : bodyText;
                    const embed = {
                        title: `Throne webhook (${sub.purpose})${eventType ? ` · ${eventType}` : ''}`,
                        description: event
                            ? `**Event id:** \`${eventId || 'n/a'}\`\n**Signature header:** \`${sigHex ? SIGNATURE_HEADER : 'none'}\`\n**SHA-256:** \`${rawSha256}\``
                            : `JSON parse error: \`${jsonErr}\`\n**Signature header:** \`${sigHex ? SIGNATURE_HEADER : 'none'}\``,
                        color: event ? 0x4caf50 : 0xff9800,
                        fields: [
                            { name: 'Headers', value: '```json\n' + JSON.stringify(headersObj, null, 2).slice(0, 1000) + '\n```' },
                            { name: 'Body',    value: '```json\n' + bodyPreview + '\n```' },
                        ],
                        footer: { text: `probe · subscription #${sub.id} · event row #${eventRowId || '?'} · ${sub.purpose}` },
                        timestamp: new Date().toISOString(),
                    };
                    await channel.send({ embeds: [embed] });
                    pool.execute(`UPDATE throne_webhook_events SET posted_discord = 1, processed_at = CURRENT_TIMESTAMP WHERE id = ?`,
                        [eventRowId]).catch(() => {});
                } catch (err) {
                    logger.error(`${LOG} probe forward failed`, { err: err.message, subId: sub.id, eventRowId });
                }
            }
        });
    },
);

// Ping endpoint for subscription health checks (no event fire).
router.get('/:token/ping', async (req, res) => {
    try {
        const [rows] = await pool.execute(
            `SELECT id, guild_id, channel_id, purpose, enabled, event_count, last_event_at
               FROM throne_webhook_subscriptions WHERE token = ?`,
            [req.params.token]);
        const sub = rows[0];
        if (!sub) return res.status(404).json({ error: 'unknown token' });
        res.json({
            ok: true, subscriptionId: sub.id,
            guildId: sub.guild_id, channelId: sub.channel_id,
            purpose: sub.purpose, enabled: !!sub.enabled,
            eventCount: sub.event_count, lastEventAt: sub.last_event_at,
            pubkeyLoaded: throneKeyLoaded,
        });
    } catch (err) {
        logger.error(`${LOG} ping failed`, { err: err.message });
        res.status(500).end();
    }
});

export default router;
