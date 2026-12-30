/**
 * VC sound drop clips, managed from the dashboard. Clips are added with the Soundboard's form, on both pages
 * (POST /api/guilds/:guildId/soundboard/sounds): one library, one form, one limit (core/soundboard-manager.js).
 *   GET    /api/guilds/:guildId/vc-sounds                 this server's clips + whether drops are on
 *   PATCH  /api/guilds/:guildId/vc-sounds/:name           { enabled }
 *   DELETE /api/guilds/:guildId/vc-sounds/:name
 *   GET    /api/guilds/:guildId/vc-sounds/:name/audio     the file, for the page's preview player
 * Files live in sounds/<guildId>/<name><ext>, their rows in vc_sound_files.
 */
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pool from '../../../../utils/db.js';
import logger from '../../../../utils/logger.js';

const router = express.Router({ mergeParams: true });
const SOUNDS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', 'sounds');
const TYPES = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.webm': 'audio/webm' };

const guildDir = (guildId) => path.join(SOUNDS_DIR, guildId);
/** Only ever touch files inside this server's own folder. */
function insideGuildDir(guildId, file) {
    const rel = path.relative(guildDir(guildId), path.resolve(file || ''));
    return !!file && !rel.startsWith('..') && !path.isAbsolute(rel);
}

router.get('/', async (req, res) => {
    const { guildId } = req.params;
    try {
        const [rows] = await pool.execute(
            'SELECT name, enabled, play_count, added_by, created_at, file_path FROM vc_sound_files WHERE guild_id = ? ORDER BY name',
            [guildId]);
        const [[cfg]] = await pool.execute('SELECT enabled FROM vc_sound_config WHERE guild_id = ?', [guildId]);
        res.json({
            dropsEnabled: !!cfg?.enabled,
            sounds: rows.map(r => ({
                name: r.name, enabled: !!r.enabled, plays: r.play_count || 0, addedBy: r.added_by,
                createdAt: r.created_at, missing: !fs.existsSync(r.file_path),
            })),
        });
    } catch (error) {
        logger.error('[VCSounds API] list failed', { error: error.message });
        res.status(500).json({ error: 'Could not load the clips.' });
    }
});

router.patch('/:name', async (req, res) => {
    const { guildId, name } = req.params;
    const enabled = req.body?.enabled ? 1 : 0;
    try {
        const [r] = await pool.execute('UPDATE vc_sound_files SET enabled = ? WHERE guild_id = ? AND name = ?', [enabled, guildId, name]);
        if (!r.affectedRows) return res.status(404).json({ error: 'No clip with that name.' });
        res.json({ ok: true, enabled: !!enabled });
    } catch (error) {
        logger.error('[VCSounds API] toggle failed', { error: error.message });
        res.status(500).json({ error: 'Could not update the clip.' });
    }
});

router.delete('/:name', async (req, res) => {
    const { guildId, name } = req.params;
    try {
        const [[row]] = await pool.execute('SELECT file_path FROM vc_sound_files WHERE guild_id = ? AND name = ?', [guildId, name]);
        if (!row) return res.status(404).json({ error: 'No clip with that name.' });
        await pool.execute('DELETE FROM vc_sound_files WHERE guild_id = ? AND name = ?', [guildId, name]);
        if (insideGuildDir(guildId, row.file_path) && fs.existsSync(row.file_path)) fs.unlinkSync(row.file_path);
        res.json({ ok: true });
    } catch (error) {
        logger.error('[VCSounds API] delete failed', { error: error.message });
        res.status(500).json({ error: 'Could not remove the clip.' });
    }
});

router.get('/:name/audio', async (req, res) => {
    const { guildId, name } = req.params;
    try {
        const [[row]] = await pool.execute('SELECT file_path FROM vc_sound_files WHERE guild_id = ? AND name = ?', [guildId, name]);
        if (!row || !insideGuildDir(guildId, row.file_path) || !fs.existsSync(row.file_path)) return res.status(404).end();
        res.type(TYPES[path.extname(row.file_path).toLowerCase()] || 'application/octet-stream');
        res.set('Cache-Control', 'private, max-age=300');
        fs.createReadStream(row.file_path).pipe(res);
    } catch (error) {
        logger.error('[VCSounds API] audio failed', { error: error.message });
        res.status(500).end();
    }
});

export default router;
