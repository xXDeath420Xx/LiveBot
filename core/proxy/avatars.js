/**
 * Proxy member avatars. Discord attachment links expire within a day and a link someone else hosts can change or vanish,
 * so every avatar is fetched once (through utils/safe-fetch.js: public hosts only, size-capped), turned into a 256 × 256
 * PNG and kept in dashboard/public/uploads, which the site serves at /uploads/. The webhook then shows that address.
 *
 *   saveAvatarFromUrl(userId, memberId, url)      → file name   (throws AvatarError)
 *   saveAvatarFromBuffer(userId, memberId, buf)   → file name   (the dashboard's upload)
 *   avatarPng(buf)                                 → the 256 × 256 PNG of an uploaded picture (also the bot's own, Appearance page)
 *   avatarUrl(file)                                → https://…/uploads/<file> | null
 *   removeAvatarFile(file)                         deletes one of these files by its literal name (any other name is refused)
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { safeFetch } from '../../utils/safe-fetch.js';

export const UPLOAD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dashboard/public/uploads');
export const AVATAR_MAX_BYTES = 8 * 1024 * 1024;
const FILE_RE = /^proxy_\d{5,20}_\d{1,10}_\d{10,16}\.png$/;

export class AvatarError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

export function avatarUrl(file, base = process.env.DASHBOARD_URL || 'https://certifriedmultitool.com') {
    if (!file || !FILE_RE.test(String(file))) return null;
    return `${String(base).replace(/\/$/, '')}/uploads/${file}`;
}

export async function avatarPng(buf) {
    if (!buf?.length) throw new AvatarError('empty', 'That image is empty.');
    if (buf.length > AVATAR_MAX_BYTES) throw new AvatarError('too_big', 'That image is over 8 MB.');
    try {
        return await sharp(buf, { animated: false, limitInputPixels: 40_000_000 })
            .rotate().resize(256, 256, { fit: 'cover', position: 'attention' }).png({ compressionLevel: 9 }).toBuffer();
    } catch {
        throw new AvatarError('not_image', 'That does not look like a picture CertiFried can read (PNG, JPEG, GIF or WebP).');
    }
}

export async function saveAvatarFromBuffer(userId, memberId, buf) {
    const png = await avatarPng(buf);
    const file = `proxy_${String(userId).replace(/\D/g, '')}_${Number(memberId) || 0}_${Date.now()}.png`;
    await fs.mkdir(UPLOAD_DIR, { recursive: true });
    await fs.writeFile(path.join(UPLOAD_DIR, file), png);
    return file;
}

export async function saveAvatarFromUrl(userId, memberId, url, { fetchImpl = safeFetch } = {}) {
    let res;
    try {
        res = await fetchImpl(String(url || '').trim(), { maxBytes: AVATAR_MAX_BYTES + 1, timeoutMs: 15_000, accept: 'image/*' });
    } catch (err) {
        throw new AvatarError('fetch', `CertiFried could not download that picture (${String(err?.message || 'error').slice(0, 80)}).`);
    }
    if (res.truncated) throw new AvatarError('too_big', 'That image is over 8 MB.');
    return saveAvatarFromBuffer(userId, memberId, res.buffer);
}

export async function removeAvatarFile(file) {
    if (!file || !FILE_RE.test(String(file))) return false;
    try { await fs.unlink(path.join(UPLOAD_DIR, String(file))); return true; } catch { return false; }
}

export default { UPLOAD_DIR, AVATAR_MAX_BYTES, AvatarError, avatarUrl, saveAvatarFromBuffer, saveAvatarFromUrl, removeAvatarFile };
