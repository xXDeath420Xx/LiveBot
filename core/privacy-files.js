/*
 * Files on disk that belong to rows /privacy delete removes (29 December 2026). The delete plan only knows tables, so two kinds
 * of files outlived their rows: the pictures of a member's proxy members, which anybody could open at /uploads/, and what they
 * uploaded to a Creator Showcase.
 *
 *   memberFiles(db, userId)   read before the rows go: { pictures: [file names], showcase: [item ids] }
 *   removeFiles(files)        after they are gone. Never throws. Returns how many were removed.
 *
 * Names come from our own columns and are checked all the same, so nothing outside those two folders can be touched.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from '../utils/logger.js';

const SHOWCASE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'showcase');   // core/showcase-manager.js
const SHOWCASE_ID = /^[0-9a-f]{16}$/;

export async function memberFiles(db, userId) {
    const column = async (sql) => {
        try { const [rows] = await db.query(sql, [String(userId)]); return rows.map((r) => r.v).filter(Boolean).map(String); } catch (error) {
            if (error?.code !== 'ER_NO_SUCH_TABLE') logger.warn('[Privacy] Could not list a member\'s files', { error: error.message });
            return [];
        }
    };
    return {
        pictures: await column('SELECT avatar_file AS v FROM proxy_members WHERE user_id = ?'),
        showcase: await column('SELECT id AS v FROM showcase_items WHERE creator_id = ?'),
    };
}

export async function removeFiles({ pictures = [], showcase = [] } = {}, { removePicture = null, showcaseDir = SHOWCASE_DIR } = {}) {
    let removed = 0;
    if (pictures.length) {
        const remove = removePicture || (await import('./proxy/avatars.js')).removeAvatarFile;   // refuses any other file name
        for (const file of pictures) if (await remove(file).catch(() => false)) removed++;
    }
    for (const id of showcase) {
        if (!SHOWCASE_ID.test(id)) continue;
        try { await fs.rm(path.join(showcaseDir, id), { recursive: true }); removed++; } catch (error) {
            if (error.code !== 'ENOENT') logger.error('[Privacy] A showcase upload could not be removed', { error: error.message });
        }
    }
    return removed;
}

export default { memberFiles, removeFiles };
