/*
 * What a server follows on Steam (steam_watchers): /media steam watch, unwatch and watchers, and the list on the Steam Watch page
 * (core/page-lists/steam.js). One place for both. core/steam-watcher-manager.js does the looking and the posting.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import SteamAPIService, { noPriceReason } from '../utils/services/steam-api.js';

export const WATCH_TYPES = Object.freeze({
    app_news: 'News Updates',
    app_price: 'Price Changes',
    app_workshop: 'Workshop Items',
    free_promotions: 'Free Promotions',
    valve_news: 'Valve News',
});
/** These two are about Steam as a whole: no game belongs to them, so the row holds this in place of an app id. */
const WHOLE_STEAM = Object.freeze({ free_promotions: 'free', valve_news: '593110' });
export const needsGame = (type) => !Object.hasOwn(WHOLE_STEAM, type);

/** What to tell somebody who watches the price of a game that has none (noPriceReason). The first price is noted, a change of it is posted. */
export const NO_PRICE = Object.freeze({
    free: 'This game is free, so there is no price to watch. The bot posts only if it starts to cost something.',
    soon: 'This game is not out yet and has no price. The bot notes the first price Steam shows and posts when it changes.',
    packages: 'Steam sells this game only in packages and shows no price for the game itself, so there is nothing to post. If the part you want has its own store page, watch that one.',
    unsold: 'Steam shows no price for this game in your currency, so there is nothing to post for now.',
});

const regionFor = async (guildId) => {
    const [[row]] = await pool.execute('SELECT currency FROM steam_guild_settings WHERE guild_id = ?', [guildId]);
    return row?.currency || 'us';
};

let shared = null;
const steam = () => (shared ??= new SteamAPIService());

/**
 * The game somebody means, by its name or its app id.
 * @returns {Promise<{ ok: true, id: string, name: string } | { ok: false, error: string, games?: Array<{ id: string, name: string }> }>}
 *          games: several have that name, one has to be picked
 */
export async function findGame(text, { api = steam() } = {}) {
    const wanted = String(text ?? '').trim();
    if (!wanted) return { ok: false, error: 'Which game? Type its name or its app ID.' };
    let id = wanted;
    if (!/^\d+$/.test(wanted)) {
        const found = await api.searchApps(wanted, 5);
        if (!found.length) return { ok: false, error: `Steam knows no game called "${wanted}". Try another spelling, or type the app ID from its store page.` };
        if (found.length > 1) return { ok: false, error: `Steam has several games for "${wanted}".`, games: found.map((g) => ({ id: String(g.app_id), name: g.name })) };
        id = String(found[0].app_id);
    }
    const details = await api.getAppDetails(id);
    return details ? { ok: true, id, name: details.name } : { ok: false, error: `Steam has no game with the app ID ${id}, or did not answer just now.` };
}

export async function listWatchers(guildId, { channelId = null, limit = 100 } = {}) {
    const [rows] = await pool.execute(
        `SELECT * FROM steam_watchers WHERE guild_id = ? ${channelId ? 'AND discord_channel_id = ?' : ''} ORDER BY created_at DESC, id DESC
          LIMIT ${Math.max(1, Math.min(500, Number(limit) || 100))}`, [guildId, ...(channelId ? [channelId] : [])]);
    return rows;
}

export async function getWatcher(guildId, id) {
    const [[row]] = await pool.execute('SELECT * FROM steam_watchers WHERE id = ? AND guild_id = ?', [id, guildId]);
    return row || null;
}

/**
 * The price watchers among these that can post nothing, as Steam answered the bot's last look. Steam is not asked again.
 * @returns {Promise<Map<number, string>>} watcher id to the sentence that says why
 */
export async function withoutPrice(guildId, watchers, { api = steam() } = {}) {
    const priced = watchers.filter((w) => w.watcher_type === 'app_price');
    if (!priced.length) return new Map();
    const details = await api.lastDetails([...new Set(priced.map((w) => String(w.steam_id)))], await regionFor(guildId));
    return new Map(priced.map((w) => [w.id, NO_PRICE[noPriceReason(details.get(String(w.steam_id)))]]).filter(([, note]) => note));
}

const ids = (list) => (list?.length ? JSON.stringify([...new Set(list.map(String))]) : null);
const TWICE = { ok: false, twice: true, error: 'That channel gets this already.' };

/** Follow something in a channel; `note`: why nothing will come of it for now. @returns {Promise<{ ok: true, watcher: object, note: string|null } | { ok: false, error: string, games?: object[], twice?: boolean }>} */
export async function addWatcher(guildId, { type, game = null, channelId, roleIds = [] }, { api = steam() } = {}) {
    if (!Object.hasOwn(WATCH_TYPES, type)) return { ok: false, error: 'Pick what to watch for.' };
    const app = needsGame(type) ? await findGame(game, { api }) : { ok: true, id: WHOLE_STEAM[type], name: WATCH_TYPES[type] };
    if (!app.ok) return app;
    const [[there]] = await pool.execute(
        `SELECT id FROM steam_watchers WHERE guild_id = ? AND discord_channel_id = ? AND watcher_type = ? ${needsGame(type) ? 'AND steam_id = ?' : ''} LIMIT 1`,
        [guildId, channelId, type, ...(needsGame(type) ? [app.id] : [])]);
    if (there) return TWICE;
    const [res] = await pool.execute(
        `INSERT INTO steam_watchers (guild_id, discord_channel_id, watcher_type, steam_id, steam_name, mention_role_ids, check_interval_minutes, is_enabled)
         VALUES (?, ?, ?, ?, ?, ?, 30, TRUE)`, [guildId, channelId, type, app.id, app.name, ids(roleIds)]);
    logger.info(`[Steam] Watcher created: ${type}:${app.id} in guild ${guildId}`);
    const why = type === 'app_price' ? noPriceReason(await api.getAppDetails(app.id, await regionFor(guildId))) : null;
    return { ok: true, watcher: await getWatcher(guildId, res.insertId), note: NO_PRICE[why] ?? null };
}

/** Move a watcher to another channel, change whom it pings, pause it or let it go on. What it watches stays; members it pings are left alone. */
export async function updateWatcher(guildId, id, { channelId, roleIds, enabled }) {
    const row = await getWatcher(guildId, id);
    if (!row) return { ok: false, error: 'That is not on the list any more.' };
    try {
        await pool.execute('UPDATE steam_watchers SET discord_channel_id = ?, mention_role_ids = ?, is_enabled = ? WHERE id = ? AND guild_id = ?',
            [channelId, ids(roleIds), enabled ? 1 : 0, row.id, guildId]);
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return TWICE;
        throw err;
    }
    return { ok: true, watcher: await getWatcher(guildId, row.id) };
}

/** @returns {Promise<object|null>} what was removed */
export async function removeWatcher(guildId, id) {
    const row = await getWatcher(guildId, id);
    if (!row) return null;
    await pool.execute('DELETE FROM steam_watchers WHERE id = ? AND guild_id = ?', [row.id, guildId]);
    logger.info(`[Steam] Watcher removed: ${row.id} from guild ${guildId}`);
    return row;
}
