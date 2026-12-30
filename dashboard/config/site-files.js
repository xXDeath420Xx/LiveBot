/*
 * The site's styles, scripts, pictures and libraries (dashboard/public), served before the session middleware.
 *
 *   /vendor/<library>-<version>/   third-party libraries: a file there never changes, so it is kept for a year
 *   /fonts/<font>-<version>-...    the same for the fonts (css/fonts.css, css/card-fonts.css, css/cf-ui.css)
 *   ?v=<hash>                      the view engine adds the hash of a style's, script's or picture's content to its address
 *                                  (services/view-engine.js), so a changed file has a new one: kept for a year when the
 *                                  hash is the file's own
 *   everything else                the browser asks each time whether it changed (ETag). "private" because Cloudflare puts its
 *                                  own 4 hours in place of a shorter time, and leaves private answers alone: a script
 *                                  that imports another by its plain address would run with an old copy after a deploy
 *
 * The hash is checked: an address with the hash of the next version could otherwise be asked for just before a deploy, and
 * leave the old file in every cache under the new address.
 */
import path from 'node:path';
import express from 'express';
import { fileHash } from '../services/view-engine.js';

const FOLDERS = Object.freeze(['css', 'js', 'img', 'images', 'icons', 'backgrounds']);
const YEAR = 'public, max-age=31536000, immutable';
const ASK = 'private, no-cache';

export function siteFiles(publicDir) {
    const hashes = new Map();   // file -> { at, hash }
    const hashOf = (file, stat) => {
        const at = `${stat.mtimeMs}:${stat.size}`;
        if (hashes.get(file)?.at !== at) hashes.set(file, { at, hash: fileHash(publicDir, `/${path.relative(publicDir, file).split(path.sep).join('/')}`) });
        return hashes.get(file).hash;
    };
    const setHeaders = (res, file, stat) => {
        const { v } = res.req.query;
        res.setHeader('Cache-Control', typeof v === 'string' && v && v === hashOf(file, stat) ? YEAR : ASK);
    };
    const router = express.Router();
    for (const folder of ['vendor', 'fonts']) router.use(`/${folder}`, express.static(path.join(publicDir, folder), { maxAge: '365d', immutable: true }));
    for (const folder of FOLDERS) router.use(`/${folder}`, express.static(path.join(publicDir, folder), { setHeaders }));
    // Asked for by address, whatever a page's own icon is (browsers, link previews, feed readers).
    router.get('/favicon.ico', (_req, res) => res.sendFile('icons/favicon.ico', { root: publicDir, maxAge: '7d' }));
    return router;
}

export default siteFiles;
