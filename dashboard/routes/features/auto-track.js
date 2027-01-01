import express from 'express';
import pool from '../../../utils/db.js';
import { ensureAuth, ensureGuildPerms } from '../api.js';
import logger from '../../../utils/logger.js';
import { invalidateAutoTrackConfig, requestAutoTrackScan } from '../../../events/presenceUpdate.js';
import { autoTrackOptionUpdates, optionRow } from '../../../core/auto-track-rules.js';
import { refuseAutoTrack } from '../../services/given-roles.js';

const router = express.Router();

// GET /api/guilds/:guildId/auto-track/configs
router.get('/:guildId/auto-track/configs', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const [rows] = await pool.execute(
            'SELECT * FROM guild_streamer_auto_track WHERE guild_id = ? ORDER BY auto_id',
            [req.guildId]
        );
        res.json({ success: true, configs: rows });
    } catch (error) {
        logger.error('[API AutoTrack GET] Error:', { error: error.message });
        res.status(500).json({ error: 'Failed to fetch auto-track configs' });
    }
});

// POST /api/guilds/:guildId/auto-track/configs
router.post('/:guildId/auto-track/configs', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const { role_id, announcement_channel_id, live_role_id, delete_on_end, edit_on_end } = req.body;
        // Level members must reach before they are auto-tracked (0 = none). H-810: enforced, never settable.
        const minLevel = Math.min(Math.max(Number.parseInt(req.body.min_level, 10) || 0, 0), 500);

        if (!announcement_channel_id) {
            return res.status(400).json({ error: 'announcement_channel_id is required' });
        }

        const roleId = role_id || null;
        const liveRoleId = live_role_id || null;
        const deleteOnEnd = delete_on_end !== undefined ? (delete_on_end ? 1 : 0) : 1;
        const editOnEnd = edit_on_end !== undefined ? (edit_on_end ? 1 : 0) : 0;
        // grant_streamer_role / track_youtube / track_kick (migration 517): only the ones the page sent are written;
        // a new row without them gets the column defaults (Streamer role on, Twitch only), today's behaviour.
        const opts = autoTrackOptionUpdates(req.body);

        const [[was]] = await pool.execute('SELECT * FROM guild_streamer_auto_track WHERE guild_id = ? AND role_id <=> ?', [req.guildId, roleId]);
        const no = await refuseAutoTrack(req, was || null, { ...optionRow(opts), role_id: roleId, live_role_id: liveRoleId, min_level: minLevel, enabled: 1 });
        if (no) return res.status(400).json({ error: no });

        // Application-layer enforcement: only one NULL-role row per guild
        if (!roleId) {
            const [existing] = await pool.execute(
                'SELECT auto_id FROM guild_streamer_auto_track WHERE guild_id = ? AND role_id IS NULL',
                [req.guildId]
            );
            if (existing.length > 0) {
                await pool.execute(
                    `UPDATE guild_streamer_auto_track SET announcement_channel_id = ?, live_role_id = ?, delete_on_end = ?, edit_on_end = ?, min_level = ?, ${opts.columns.map(c => `${c}, `).join('')}enabled = 1 WHERE guild_id = ? AND role_id IS NULL`,
                    [announcement_channel_id, liveRoleId, deleteOnEnd, editOnEnd, minLevel, ...opts.values, req.guildId]
                );
                invalidateAutoTrackConfig(req.guildId);
                requestAutoTrackScan(req.guildId);
                return res.json({ success: true, message: 'Updated existing "any member" mapping' });
            }
        }

        const optNames = opts.columns.map(c => c.replace(' = ?', ''));
        await pool.execute(`
            INSERT INTO guild_streamer_auto_track (guild_id, role_id, announcement_channel_id, live_role_id, delete_on_end, edit_on_end, min_level, ${optNames.map(n => `${n}, `).join('')}enabled)
            VALUES (?, ?, ?, ?, ?, ?, ?, ${optNames.map(() => '?, ').join('')}1)
            ON DUPLICATE KEY UPDATE
                announcement_channel_id = VALUES(announcement_channel_id), live_role_id = VALUES(live_role_id),
                delete_on_end = VALUES(delete_on_end), edit_on_end = VALUES(edit_on_end), min_level = VALUES(min_level),
                ${optNames.map(n => `${n} = VALUES(${n}), `).join('')}enabled = 1
        `, [req.guildId, roleId, announcement_channel_id, liveRoleId, deleteOnEnd, editOnEnd, minLevel, ...opts.values]);

        invalidateAutoTrackConfig(req.guildId);

        // Members already streaming right now are picked up too (by the bot: this process does not see their status)
        requestAutoTrackScan(req.guildId);

        res.json({ success: true, message: 'Auto-track mapping added' });
    } catch (error) {
        logger.error('[API AutoTrack POST] Error:', { error: error.message });
        res.status(500).json({ error: 'Failed to add auto-track mapping' });
    }
});

// PATCH /api/guilds/:guildId/auto-track/configs/:autoId (edit settings)
router.patch('/:guildId/auto-track/configs/:autoId', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const { announcement_channel_id, role_id, live_role_id, delete_on_end, edit_on_end } = req.body;

        // Build dynamic SET clause from provided fields
        const updates = [];
        const params = [];

        if (announcement_channel_id !== undefined) {
            updates.push('announcement_channel_id = ?');
            params.push(announcement_channel_id);
        }
        if (role_id !== undefined) {
            updates.push('role_id = ?');
            params.push(role_id || null);
        }
        if (live_role_id !== undefined) {
            updates.push('live_role_id = ?');
            params.push(live_role_id || null);
        }
        if (delete_on_end !== undefined) {
            updates.push('delete_on_end = ?');
            params.push(delete_on_end ? 1 : 0);
        }
        if (edit_on_end !== undefined) {
            updates.push('edit_on_end = ?');
            params.push(edit_on_end ? 1 : 0);
        }
        if (req.body.min_level !== undefined) {
            updates.push('min_level = ?');
            params.push(Math.min(Math.max(Number.parseInt(req.body.min_level, 10) || 0, 0), 500));
        }
        const opts = autoTrackOptionUpdates(req.body);
        updates.push(...opts.columns);
        params.push(...opts.values);

        if (updates.length === 0) {
            return res.status(400).json({ error: 'No fields to update' });
        }

        const [[was]] = await pool.execute('SELECT * FROM guild_streamer_auto_track WHERE auto_id = ? AND guild_id = ?', [req.params.autoId, req.guildId]);
        if (!was) return res.status(404).json({ error: 'Mapping not found' });
        const no = await refuseAutoTrack(req, was, {
            ...optionRow(opts),
            role_id: role_id === undefined ? undefined : role_id || null, live_role_id: live_role_id === undefined ? undefined : live_role_id || null,
            min_level: req.body.min_level === undefined ? undefined : Number.parseInt(req.body.min_level, 10) || 0,
        });
        if (no) return res.status(400).json({ error: no });

        params.push(req.params.autoId, req.guildId);
        const [result] = await pool.execute(
            `UPDATE guild_streamer_auto_track SET ${updates.join(', ')} WHERE auto_id = ? AND guild_id = ?`,
            params
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'Mapping not found' });
        }

        invalidateAutoTrackConfig(req.guildId);
        // Turning YouTube or Kick on picks up members who are streaming / have linked Kick right now.
        if (opts.columns.length) requestAutoTrackScan(req.guildId);
        res.json({ success: true, message: 'Auto-track mapping updated' });
    } catch (error) {
        logger.error('[API AutoTrack PATCH Edit] Error:', { error: error.message });
        res.status(500).json({ error: 'Failed to update auto-track mapping' });
    }
});

// DELETE /api/guilds/:guildId/auto-track/configs/:autoId
router.delete('/:guildId/auto-track/configs/:autoId', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const [result] = await pool.execute(
            'DELETE FROM guild_streamer_auto_track WHERE auto_id = ? AND guild_id = ?',
            [req.params.autoId, req.guildId]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'Mapping not found' });
        }

        invalidateAutoTrackConfig(req.guildId);
        res.json({ success: true, message: 'Auto-track mapping removed' });
    } catch (error) {
        logger.error('[API AutoTrack DELETE] Error:', { error: error.message });
        res.status(500).json({ error: 'Failed to remove auto-track mapping' });
    }
});

// PATCH /api/guilds/:guildId/auto-track/configs/:autoId/toggle
// Body { enabled: true|false }: switched to that, whatever it was (two people saving "on" leave it on). No body: the other way round,
// as the Auto-track tab's own switch has always asked.
router.patch('/:guildId/auto-track/configs/:autoId/toggle', ensureAuth, ensureGuildPerms, async (req, res) => {
    try {
        const [[was]] = await pool.execute('SELECT * FROM guild_streamer_auto_track WHERE auto_id = ? AND guild_id = ?', [req.params.autoId, req.guildId]);
        if (!was) return res.status(404).json({ error: 'Mapping not found' });
        const wanted = typeof req.body?.enabled === 'boolean' ? req.body.enabled : null;
        const on = wanted === null ? Number(was.enabled) !== 1 : wanted;
        if (wanted !== null && on === (Number(was.enabled) === 1)) {
            res.locals.changeLogged = true;   // nothing changed: no line in the history
            return res.json({ success: true, message: 'Auto-track mapping unchanged', enabled: on });
        }
        const no = await refuseAutoTrack(req, was, { enabled: on ? 1 : 0 });
        if (no) return res.status(400).json({ error: no });

        const [result] = await pool.execute(
            'UPDATE guild_streamer_auto_track SET enabled = ? WHERE auto_id = ? AND guild_id = ?',
            [on ? 1 : 0, req.params.autoId, req.guildId]
        );

        if (result.affectedRows === 0) {
            return res.status(404).json({ error: 'Mapping not found' });
        }

        invalidateAutoTrackConfig(req.guildId);

        // If toggled ON, scan for currently streaming members
        const [check] = await pool.execute(
            'SELECT enabled FROM guild_streamer_auto_track WHERE auto_id = ? AND guild_id = ?',
            [req.params.autoId, req.guildId]
        );
        if (check.length > 0 && check[0].enabled) requestAutoTrackScan(req.guildId);

        res.json({ success: true, message: 'Auto-track mapping toggled' });
    } catch (error) {
        logger.error('[API AutoTrack PATCH] Error:', { error: error.message });
        res.status(500).json({ error: 'Failed to toggle auto-track mapping' });
    }
});

export default router;
