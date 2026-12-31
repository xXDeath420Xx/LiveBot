/*
 * Xûr, the one vendor Bungie shows without a player's sign-in: what he has, and a post when he arrives.
 *
 * GET /Destiny2/Vendors/ answers to the key alone and names one vendor with sales. The specification marks it as a preview, so an answer that
 * does not look like one is said plainly and posts nothing. What the other vendors sell depends on the character and needs a sign-in: they
 * are not here. When he comes and goes is nowhere in Bungie's data, only when what he has changes next, so no weekdays are promised.
 *
 * One post for a visit. A visit begins when an answer has him, and is over after three answers in a row without him, over half an hour at least:
 * a preview can leave him out for a moment. It is kept over restarts (destiny_api_state.xur_*); an answer that failed is neither. A server that switches the post on starts with the next visit (destiny_settings.last_xur).
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { askBungie, BungieError, remember } from './bungie.js';
import { neededNames } from './definitions.js';
import { xurMessage } from './messages.js';

export const XUR = 2190858386;
const DAY = 86_400_000;
const FORGOTTEN = 3 * DAY;   // nobody looked for so long that he may have left and come again
const AWAY = 'away';
const MISSES = 3, MISSING_MS = 30 * 60_000;

/**
 * What the answer says: { here, until, wares }. Throws when it has not the shape of an answer about vendors.
 * Entries of his menu that cost nothing and are no armour or weapon are left out.
 */
export function shapeXur(answer, known) {
    if (!answer?.vendors?.data || typeof answer.vendors.data !== 'object' || !answer.sales) throw new BungieError('failed', { message: 'Bungie does not say what Xûr has at the moment.' });
    const vendor = answer.vendors.data[XUR];
    const sales = Object.values(answer.sales.data?.[XUR]?.saleItems || {});
    if (!vendor || vendor.enabled === false || !sales.length) return { here: false, until: null, wares: [] };
    const nameOf = (hash) => known.items[hash]?.[0] || known.wares[hash] || null;
    const wares = new Map();
    for (const s of sales.sort((a, b) => (a.vendorItemIndex ?? 0) - (b.vendorItemIndex ?? 0))) {
        const name = nameOf(s.itemHash), gear = known.items[s.itemHash];
        const cost = (s.costs || []).filter((c) => c.quantity > 0).map((c) => ({ name: nameOf(c.itemHash) || 'of something without a name', quantity: c.quantity }));
        if (!name || (!gear && !cost.length) || wares.has(`${name}:${gear?.[1]}`)) continue;
        wares.set(`${name}:${gear?.[1]}`, { name, kind: gear?.[1] || null, exotic: gear?.[2] === 6, cost });
    }
    const until = Date.parse(vendor.nextRefreshDate || '');
    return { here: true, until: Number.isFinite(until) ? until : null, wares: [...wares.values()].sort((a, b) => b.exotic - a.exotic || Number(!!b.kind) - Number(!!a.kind)) };
}

/** Xûr now. Throws a BungieError. */
export const xurNow = ({ maxWait } = {}) => remember('xur', 5 * 60_000, async () => {
    const known = await neededNames();
    return shapeXur(await askBungie('/Destiny2/Vendors/?components=400,401,402', { maxWait }), known);
});

/** Note what an answer said, and name the visit he is on: when it was first seen. Null once he is away. */
export async function noteVisit(here, now = Date.now()) {
    const [[was]] = await pool.execute('SELECT xur_visit, xur_looked_ms, xur_misses, xur_missing_ms FROM destiny_api_state WHERE id = 1');
    if (!was) throw new Error('destiny_api_state has no row');
    let visit = was.xur_visit && now - Number(was.xur_looked_ms) < FORGOTTEN ? was.xur_visit : null;
    const misses = here ? 0 : Math.min(Number(was.xur_misses) + 1, 100);
    const since = here ? 0 : misses === 1 ? now : Number(was.xur_missing_ms);
    if (here) visit ??= new Date(now).toISOString();
    else if (misses >= MISSES && now - since >= MISSING_MS) visit = null;
    await pool.execute('UPDATE destiny_api_state SET xur_here = ?, xur_visit = ?, xur_looked_ms = ?, xur_misses = ?, xur_missing_ms = ? WHERE id = 1', [here ? 1 : 0, visit, now, misses, since]);
    return visit;
}

const take = async (guildId, was, visit) => (await pool.execute('UPDATE destiny_settings SET last_xur = ? WHERE guild_id = ? AND last_xur <=> ?', [visit, guildId, was]))[0].affectedRows > 0;

/** One server: post this visit if it was not. `send(channelId, message)` as in posts.js. Says what happened. */
export async function postXurIfDue(row, visit, xur, send) {
    if (row.last_xur === null) { await take(row.guild_id, null, visit ?? AWAY); return 'first'; }
    if (!visit) return 'away';
    if (row.last_xur === visit) return 'done';
    if (!xur.here) return 'away';
    if (!xur.wares.length) return 'nothing';
    if (!await take(row.guild_id, row.last_xur, visit)) return 'done';
    const giveBack = () => take(row.guild_id, visit, row.last_xur);
    try {
        if (!await send(row.xur_channel_id, xurMessage(row.guild_id, xur, { arrived: true }))) return 'posted';
        await giveBack();
        return 'no channel';
    } catch (err) {
        logger.warn(`[Destiny] ${row.guild_id}: the post about Xûr was not sent, trying again: ${err.message}`);
        await giveBack();
        return 'not sent';
    }
}
