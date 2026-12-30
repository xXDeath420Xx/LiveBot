/**
 * Phishing Detection API
 * GET/PUT config including exempt channels and report channel
 */

import express from 'express';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';
import { normalizeHost } from '../../../../core/safe-domains.js';
import { saveTellsMember } from '../../../../core/phishing-notice.js';
import { invalidate as phishingChanged } from '../../../../core/message-threats.js';

const router = express.Router({ mergeParams: true });

/**
 * Store allowlist entries as bare hosts.
 *
 * The field is labelled "domains" but people paste what they copied, so
 * "https://www.example.com/" arrives here regularly. Detection compares against
 * an extracted hostname, so storing the raw string produced an allowlist that
 * displayed correctly and matched nothing.
 */
function normalizeWhitelist(raw) {
    if (!raw || raw === '[]') return '[]';
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return raw; }
    if (!Array.isArray(parsed)) return raw;
    const hosts = [...new Set(parsed.map(normalizeHost).filter(Boolean))];
    return JSON.stringify(hosts);
}

/**
 * GET /api/guilds/:guildId/phishing
 */
router.get('/', async (req, res) => {
    try {
        const { guildId } = req.params;
        const [config] = await pool.execute(
            'SELECT * FROM phishing_config WHERE guild_id = ?',
            [guildId]
        );

        res.json({
            success: true,
            config: config[0] || {
                enabled: false,
                action: 'delete',
                mute_duration_minutes: 30,
                alert_channel_id: null,
                whitelist_domains: '[]',
                log_detections: true,
                exempt_channels: '[]',
                report_channel_id: null
            }
        });
    } catch (error) {
        logger.error('[API Phishing GET] Error:', error);
        res.status(500).json({ error: 'Failed to fetch phishing config' });
    }
});

/**
 * PUT /api/guilds/:guildId/phishing
 */
router.put('/', async (req, res) => {
    try {
        const { guildId } = req.params;
        const {
            enabled,
            action,
            mute_duration_minutes,
            alert_channel_id,
            whitelist_domains,
            log_detections,
            exempt_channels,
            report_channel_id,
            scan_images,
            scam_picture_ban,
            dm_user
        } = req.body;
        // Reading text in images had no switch (H-811). Left out of the request: unchanged (new rows: on).
        const scanImages = scan_images === undefined ? null : (scan_images ? 1 : 0);

        // Validate JSON arrays if provided
        for (const [field, value] of [['exempt_channels', exempt_channels], ['whitelist_domains', whitelist_domains]]) {
            if (value && value !== '[]') {
                try {
                    const parsed = JSON.parse(value);
                    if (!Array.isArray(parsed)) {
                        return res.status(400).json({ error: `${field} must be a JSON array` });
                    }
                } catch {
                    return res.status(400).json({ error: `${field} must be valid JSON` });
                }
            }
        }

        await pool.execute(`
            INSERT INTO phishing_config (guild_id, enabled, action, mute_duration_minutes, alert_channel_id, whitelist_domains, log_detections, exempt_channels, report_channel_id, scan_images)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 1))
            ON DUPLICATE KEY UPDATE
                scan_images = COALESCE(?, scan_images),
                enabled = VALUES(enabled),
                action = VALUES(action),
                mute_duration_minutes = VALUES(mute_duration_minutes),
                alert_channel_id = VALUES(alert_channel_id),
                whitelist_domains = VALUES(whitelist_domains),
                log_detections = VALUES(log_detections),
                exempt_channels = VALUES(exempt_channels),
                report_channel_id = VALUES(report_channel_id)
        `, [
            guildId,
            enabled ? 1 : 0,
            ['delete', 'warn', 'mute', 'kick', 'ban'].includes(action) ? action : 'delete',
            // The page's range: 1 minute to 7 days.
            Math.min(10080, Math.max(1, Number.parseInt(mute_duration_minutes, 10) || 30)),
            alert_channel_id || null,
            normalizeWhitelist(whitelist_domains),
            log_detections ? 1 : 0,
            exempt_channels || '[]',
            report_channel_id || null,
            scanImages,
            scanImages
        ]);
        if (dm_user !== undefined) {
            try { await saveTellsMember(guildId, !!dm_user); } catch (err) {
                if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err;   // migration 650 has not run yet
            }
        }
        // On its own, so the rest is saved while the column is not there yet (migration 571). Left out of the request: unchanged.
        let banStays = false;
        if (scam_picture_ban !== undefined) {
            try {
                await pool.execute('UPDATE phishing_config SET scam_picture_ban = ? WHERE guild_id = ?', [scam_picture_ban ? 1 : 0, guildId]);
            } catch (error) {
                if (error?.code !== 'ER_BAD_FIELD_ERROR') throw error;
                banStays = !scam_picture_ban;
            }
        }
        phishingChanged(guildId);   // everything is saved: applies now, in every process, not when the caches run out
        if (banStays) return res.status(503).json({ error: 'Saved, except the ban for scam pictures: it cannot be switched off yet. Try that again in a few minutes.' });

        res.json({ success: true });
    } catch (error) {
        logger.error('[API Phishing PUT] Error:', error);
        res.status(500).json({ error: 'Failed to update phishing config' });
    }
});

export default router;
