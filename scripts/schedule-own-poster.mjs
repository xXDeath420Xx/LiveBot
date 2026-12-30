/*
 * Gives a Twitch schedule its streamer's own poster (layout 'own_poster', core/schedule-own-poster.js), or takes it away again.
 *
 *   node scripts/schedule-own-poster.mjs <schedule id> <folder>            checks the folder and says what would be stored; changes nothing
 *   node scripts/schedule-own-poster.mjs <schedule id> <folder> --save     stores the pictures and the description; the layout stays as it is
 *   node scripts/schedule-own-poster.mjs <schedule id> --use own_poster    switches the layout, and the post is made again within five minutes
 *   node scripts/schedule-own-poster.mjs <schedule id> --use rows          back to another layout, in the same way
 *   node scripts/schedule-own-poster.mjs <schedule id> --remove            takes the description and its pictures away (not while it is in use)
 *
 * The folder holds description.json, with the names of the pictures next to it (PNG, JPG or WEBP) where the stored one has their links.
 * The pictures become uploads of the schedule's server: they go when nothing names them any more, like every other upload of that server.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DAYS, OWN_POSTER, readOwnPoster } from '../core/schedule-own-poster.js';
import { UPLOAD_DIR, discardReplacedUpload, serverImageNamesIn } from '../core/server-image-uploads.js';

export const LAYOUTS = ['month', 'overlay', 'rows', 'poster', 'calendar', OWN_POSTER];
const PICTURE = /^[\w.-]+\.(png|jpe?g|webp)$/i;

/** The description in a folder and the pictures it names. Throws in plain words when something is missing. */
export function readFolder(folder) {
    const description = JSON.parse(fs.readFileSync(path.join(folder, 'description.json'), 'utf8'));
    const names = new Set();
    const picture = (name) => {
        if (!PICTURE.test(String(name)) || !fs.existsSync(path.join(folder, name))) return false;
        names.add(name);
        return true;
    };
    const { problem } = readOwnPoster(description, '0', { picture });
    if (problem) throw new Error(`description.json: ${problem}`);
    return { description, names: [...names] };
}

/** Stores a folder with a schedule. The old description's pictures go once the new one is in. */
export async function save(db, sync, folder, { dir = UPLOAD_DIR, base = '', now = Date.now() } = {}) {
    const { description, names } = readFolder(folder);
    const link = new Map(names.map((name, i) => [name, `${base.replace(/\/$/, '')}/uploads/schedule_${sync.guild_id}_${now}_${i}${path.extname(name).toLowerCase()}`]));
    const stored = structuredClone(description);
    stored.plate = link.get(stored.plate);
    for (const day of DAYS) if (stored.extra?.[day]) stored.extra[day].plate = link.get(stored.extra[day].plate);
    for (const logo of stored.logos ?? []) logo.picture = link.get(logo.picture);
    const { problem } = readOwnPoster(stored, sync.guild_id);
    if (problem) throw new Error(`not stored: ${problem}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, url] of link) fs.copyFileSync(path.join(folder, name), path.join(dir, path.basename(url)));
    await db.execute('UPDATE twitch_schedule_sync_config SET own_poster = ? WHERE id = ?', [JSON.stringify(stored), sync.id]);
    await forget(db, sync.own_poster, dir);
    return stored;
}

async function forget(db, raw, dir) {
    for (const name of serverImageNamesIn([raw])) await discardReplacedUpload(`/uploads/${name}`, null, { dir, db });
}

/** Another layout, and the post made again at the next look (every five minutes). Artwork that was made for the sync is kept. */
export async function use(db, sync, layout) {
    if (!LAYOUTS.includes(layout)) throw new Error(`"${layout}" is not one of ${LAYOUTS.join(', ')}`);
    if (layout === OWN_POSTER) {
        const { problem } = readOwnPoster(sync.own_poster, sync.guild_id);
        if (problem) throw new Error(`the layout stays as it is: ${problem}`);
    }
    await db.execute('UPDATE twitch_schedule_sync_config SET layout = ?, force_refresh = 1 WHERE id = ?', [layout, sync.id]);
}

export async function remove(db, sync, { dir = UPLOAD_DIR } = {}) {
    if (sync.layout === OWN_POSTER) throw new Error('it is in use: choose another layout first');
    await db.execute('UPDATE twitch_schedule_sync_config SET own_poster = NULL WHERE id = ?', [sync.id]);
    await forget(db, sync.own_poster, dir);
}

async function main(args) {
    const id = Number(args[0]), folder = args[1]?.startsWith('--') ? null : args[1];
    if (!Number.isInteger(id) || id < 1) throw new Error('say which schedule: its number comes first');
    const { default: pool } = await import('../utils/db.js');
    try {
        const [[sync]] = await pool.execute('SELECT id, guild_id, layout, own_poster FROM twitch_schedule_sync_config WHERE id = ?', [id]);
        if (!sync) throw new Error(`there is no schedule ${id}`);
        if (args.includes('--use')) {
            const layout = args[args.indexOf('--use') + 1];
            await use(pool, sync, layout);
            console.log(`Schedule ${id}: layout was ${sync.layout}, is ${layout} now. The post is made again within five minutes.`);
        } else if (args.includes('--remove')) {
            await remove(pool, sync);
            console.log(`Schedule ${id}: its own poster is gone.`);
        } else if (folder && args.includes('--save')) {
            await save(pool, sync, folder, { base: process.env.DASHBOARD_URL || '' });
            console.log(`Schedule ${id}: its own poster is stored. The layout is still ${sync.layout}.`);
        } else if (folder) {
            const { description, names } = readFolder(folder);
            console.log(`The folder is complete: ${names.length} pictures, ${Object.keys(description.days).join(', ')}. With --save it is stored with schedule ${id} (layout now: ${sync.layout}).`);
        } else throw new Error('say a folder, --use <layout> or --remove');
    } finally { await pool.end(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).then(() => process.exit(0), (e) => { console.error(e.message); process.exit(1); });
}
