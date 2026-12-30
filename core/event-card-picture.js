/**
 * Pictures on event cards (core/event-cards.js), uploaded on the dashboard or sent with /schedule signup, and the picture a Twitch
 * schedule is drawn on when it is sent in Discord (interactions/buttons/schedule_style.js). Each is made smaller, keeps nothing but the
 * picture itself (no camera or place data), and lies with the other server images in dashboard/public/uploads as
 * event_<guild>_<number>.webp or schedule_<guild>_<ms>_<number>.webp; core/server-image-uploads.js deletes the ones nothing uses any more.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { UPLOAD_DIR } from './server-image-uploads.js';
import { uploadUrl } from './welcome-background.js';

export const PICTURE_MAX = 8 * 1024 * 1024;
const SIDE = 1600;   // pixels: more than Discord shows

/** Save a picture; `kind` is 'event' or 'schedule'. Returns { url } or { error }, a sentence. */
export async function savePicture(guildId, buffer, { kind = 'event', dir = UPLOAD_DIR, now = Date.now() } = {}) {
    if (!buffer?.length) return { error: 'That picture is empty.' };
    if (buffer.length > PICTURE_MAX) return { error: `The picture can be at most ${PICTURE_MAX / 1048576} MB.` };
    let webp;
    try {
        webp = await sharp(buffer, { limitInputPixels: 40_000_000 }).rotate().resize({ width: SIDE, height: SIDE, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
    } catch {
        return { error: 'That is not a picture the bot can read. Use a PNG, JPG, GIF or WebP file.' };
    }
    const name = `${kind}_${guildId}_${now}${kind === 'schedule' ? '_' : ''}${Math.floor(Math.random() * 900) + 100}.webp`;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, name), webp);
    return { url: uploadUrl(name) };
}

/** The same for one that was sent in Discord, whose own link to it stops working after a day. `file`: { url, size }. */
export async function savePictureFrom(guildId, file, options) {
    if (file.size > PICTURE_MAX) return { error: `The picture can be at most ${PICTURE_MAX / 1048576} MB.` };
    const { fetchBounded } = await import('./evidence-capture.js');
    const data = await fetchBounded(file.url, PICTURE_MAX);
    return data ? savePicture(guildId, data, options) : { error: 'Discord did not hand over the picture. Send it again.' };
}
