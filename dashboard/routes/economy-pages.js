/*
 * Actions of the Economy page (dashboard/views/partials/manage/economy.ejs), whose settings form is in server.js, and the form of the Gambling
 * page (gambling.ejs).
 *
 *   POST /manage/:guildId/economy/shop/add      a new shop item
 *   POST /manage/:guildId/economy/shop/edit     item_id + the same fields, and "For sale" on or off
 *   POST /manage/:guildId/economy/shop/delete   item_id; an item somebody owns is hidden instead, so they keep it
 *   POST /manage/:guildId/economy/coins/edit    member (name, @mention or id), action give or take, amount, note
 *   POST /manage/:guildId/gambling/config       limits, the wait between games and a switch per game
 *
 * The page posts its forms with fetch and shows the sentence in the JSON answer; a plain form post gets it on the redirect. It loads again
 * after a success when the address has /add, /edit, /delete or /remove in it (dashboard/public/js/cf-forms.js).
 */
import pool from '../../utils/db.js';
import logger from '../../utils/logger.js';
import { refuseNewRewards } from '../../core/reward-roles.js';
import { refuseCurrency } from '../../core/given-roles.js';
import { saveGameSwitches } from '../../core/gambling-manager.js';

// Fields as the page's add and edit forms post them, mapped onto shop_items' columns.
const SHOP_ITEM_TYPES = ['role', 'consumable', 'collectible', 'tool', 'decoration'];
export function shopItemFromForm(body) {
    const stock = String(body.stock ?? '').trim();
    const role = /^\d{5,25}$/.test(body.role_id || '') ? body.role_id : null;
    const type = SHOP_ITEM_TYPES.includes(body.item_type) ? body.item_type : 'decoration';
    return {
        name: String(body.item_name || '').trim().slice(0, 100),
        description: String(body.item_description || '').trim() || null,
        emoji: String(body.item_emoji || '').trim().slice(0, 100) || null,
        type,
        price: Math.max(0, parseInt(body.price, 10) || 0),
        stock: stock === '' ? -1 : Math.max(0, parseInt(stock, 10) || 0),
        roleId: type === 'role' ? role : null,
        usable: body.usable || type === 'consumable' ? 1 : 0,    // using it up is what a consumable is for
        tradeable: body.tradeable ? 1 : 0,
        sellable: body.sellable ? 1 : 0,
        sellValue: body.sellable ? Math.max(0, parseInt(body.sell_value, 10) || 0) : 0,
        // "Per member" on the Economy page: blank = no limit (-1, what core/shop-manager.js treats as none).
        maxPerUser: String(body.max_per_user ?? '').trim() === '' ? -1 : Math.min(1000000, Math.max(1, parseInt(body.max_per_user, 10) || 1)),
    };
}

/** Whom a typed name, @mention or id means: { id, name } or { error }. Somebody who left counts by id while they have a wallet here. */
export async function walletOwner(guild, text) {
    const q = String(text || '').trim().replace(/^<@!?(\d+)>$/, '$1').replace(/^@/, '').slice(0, 64);
    if (!q) return { error: 'Type a member\'s name, or paste their ID.' };
    let found;
    if (/^\d{15,22}$/.test(q)) {
        const member = await guild.members.fetch(q).catch(() => null);
        if (!member) {
            const [[left]] = await pool.execute('SELECT user_id FROM user_economy WHERE guild_id = ? AND user_id = ?', [guild.id, q]);
            return left ? { id: q, name: `Former member ${q}` } : { error: 'Nobody with that ID is in this server or has a wallet here.' };
        }
        found = [member];
    } else {
        found = [...(await guild.members.search({ query: q, limit: 25 })).values()];
        const exact = found.filter((m) => [m.displayName, m.user.username, m.user.globalName].some((n) => n?.toLowerCase() === q.toLowerCase()));
        if (exact.length) found = exact;
    }
    if (!found.length) return { error: `No member found for "${q}". Type the username, or paste the ID.` };
    if (found.length > 1) {
        const list = found.slice(0, 5).map((m) => `${m.displayName} (${m.user.username})`).join(', ');
        return { error: `Several members match "${q}": ${list}${found.length > 5 ? ' and more' : ''}. Type the username, or paste the ID.` };
    }
    return found[0].user.bot ? { error: 'Bots have no wallet.' } : { id: found[0].id, name: found[0].displayName };
}

export function registerEconomyPageRoutes(app, { checkAuth, checkGuildAdmin }) {
    /** One form route: `run` answers { success } or { error }, each a sentence for the page to show. */
    const form = (path, page, run) => app.post(`/manage/:guildId/${path}`, checkAuth, checkGuildAdmin, async (req, res) => {
        const guildId = req.params.guildId;
        const answer = ({ success, error }) => (req.xhr
            ? res.status(error ? 400 : 200).json(error ? { success: false, error } : { success: true, message: success })
            : res.redirect(`/manage/${guildId}?page=${page}&${error ? 'error' : 'success'}=${encodeURIComponent(error || success)}`));
        try { return answer(await run(req, guildId)); } catch (error) {
            logger.error(`[Dashboard] ${path} failed: ${error.message}`, { guildId });
            return answer({ error: 'That did not work, and nothing was changed. Try again in a moment.' });
        }
    });
    const MISSING = { error: 'Give the item a name and a price, and a role item the role it gives.' };

    // A role item gives its role to whoever buys it, so it must be one the person who sells it could give (core/reward-roles.js).
    // `was`: the item as it is. Its role stays; one with staff permissions is asked about again when more people can get it.
    const more = (now, before) => before !== null && (now === null || Number(now) > Number(before));   // null: no limit
    const roleProblem = (req, item, was = null) => (item.type === 'role' ? refuseNewRewards(req.guildObject, req.user.id, { item: item.roleId }, { item: was?.item_type === 'role' ? was.role_id : null }, {
        noStaff: true,
        anew: !!was && (Number(item.price) < Number(was.price) || more(item.stock, was.stock) || (req.body.max_per_user !== undefined && more(item.maxPerUser, was.max_per_user))
            || (!!req.body.has_active && !!req.body.is_active && !Number(was.is_active))),
    }) : null);

    form('economy/shop/add', 'economy', async (req, guildId) => {
        const item = shopItemFromForm(req.body);
        if (!item.name || req.body.price === undefined || req.body.price === '' || (item.type === 'role' && !item.roleId)) return MISSING;
        const problem = await roleProblem(req, item);
        if (problem) return { error: problem };
        await pool.execute(
            `INSERT INTO shop_items (guild_id, item_name, item_description, item_emoji, item_type, price, stock,
                                     role_id, usable, tradeable, sellable, sell_value, max_per_user)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [guildId, item.name, item.description, item.emoji, item.type, item.price, item.stock,
                item.roleId, item.usable, item.tradeable, item.sellable, item.sellValue, item.maxPerUser]);
        return { success: `${item.name} is in the shop.` };
    });

    form('economy/shop/edit', 'economy', async (req, guildId) => {
        const item = shopItemFromForm(req.body);
        if (!item.name || (item.type === 'role' && !item.roleId)) return MISSING;
        const [[was]] = await pool.execute('SELECT * FROM shop_items WHERE guild_id = ? AND id = ?', [guildId, req.body.item_id]);
        const problem = await roleProblem(req, item, was);
        if (problem) return { error: problem };
        await pool.execute(
            `UPDATE shop_items SET item_name = ?, item_description = ?, item_emoji = ?, item_type = ?, price = ?, stock = ?,
                                   role_id = ?, usable = ?, tradeable = ?, sellable = ?, sell_value = ?
             WHERE guild_id = ? AND id = ?`,
            [item.name, item.description, item.emoji, item.type, item.price, item.stock,
                item.roleId, item.usable, item.tradeable, item.sellable, item.sellValue, guildId, req.body.item_id]);
        // Fields the 2026-11-18 edit dialog added; an older form that does not send them leaves them alone.
        if (req.body.max_per_user !== undefined) {
            await pool.execute('UPDATE shop_items SET max_per_user = ? WHERE guild_id = ? AND id = ?', [item.maxPerUser, guildId, req.body.item_id]);
        }
        if (req.body.has_active) {
            await pool.execute('UPDATE shop_items SET is_active = ? WHERE guild_id = ? AND id = ?', [req.body.is_active ? 1 : 0, guildId, req.body.item_id]);
        }
        return { success: `${item.name} is saved.` };
    });

    form('economy/shop/delete', 'economy', async (req, guildId) => {
        // Deleting the row would take the item away from everybody who bought it (shop_inventory hangs on it).
        const [[owners]] = await pool.execute('SELECT COUNT(*) AS n FROM shop_inventory WHERE guild_id = ? AND item_id = ? AND quantity > 0', [guildId, req.body.item_id]);
        if (Number(owners?.n)) {
            await pool.execute('UPDATE shop_items SET is_active = 0 WHERE guild_id = ? AND id = ?', [guildId, req.body.item_id]);
            return { success: 'It is out of the shop. Members own it and keep it, so it stays in this list as hidden.' };
        }
        await pool.execute('DELETE FROM shop_items WHERE guild_id = ? AND id = ?', [guildId, req.body.item_id]);
        return { success: 'The item is deleted.' };
    });

    form('economy/coins/edit', 'economy', async (req, guildId) => {
        const amount = Math.floor(Number(req.body.amount));
        if (!(amount >= 1 && amount <= 1e9)) return { error: 'Type an amount from 1 to 1,000,000,000.' };
        const who = await walletOwner(req.guildObject, req.body.member);
        if (who.error) return { error: who.error };

        const { addCurrency, removeCurrency, getEconomyConfig } = await import('../../core/economy-manager.js');
        const { currency_name: coins } = await getEconomyConfig(guildId);
        const n = (x) => Number(x).toLocaleString('en-US');
        const note = String(req.body.note || '').trim().slice(0, 200);
        const text = (what) => (note ? `${what} by staff: ${note}` : `${what} by staff`);
        if (req.body.action === 'take') {
            const row = await removeCurrency(guildId, who.id, amount, text('Taken'), { type: 'admin_take', userId: req.user.id });
            const taken = row.before - row.wallet;
            if (!taken) return { error: `${who.name} has nothing in the wallet, and ${n(row.bank)} ${coins} in the bank. Nothing was changed.` };
            return { success: `Took ${n(taken)} ${coins} from ${who.name}${taken < amount ? ', all that was in the wallet' : ''}. In it now: ${n(row.wallet)}.` };
        }
        const no = await refuseCurrency({ guild: req.guildObject, guildId, userId: req.user.id }, 'coins');
        if (no) return { error: no };
        const row = await addCurrency(guildId, who.id, amount, text('Given'), { type: 'admin_give', userId: req.user.id });
        return { success: `Gave ${n(amount)} ${coins} to ${who.name}. In the wallet now: ${n(row.wallet)}.` };
    });

    form('gambling/config', 'gambling', async (req, guildId) => {
        const { enabled, min_bet, max_bet, cooldown, games } = req.body;
        const minBet = Math.max(1, parseInt(min_bet, 10) || 10);
        const maxBet = Math.max(minBet, parseInt(max_bet, 10) || 10000);
        await pool.execute('INSERT INTO gambling_config (guild_id, enabled, min_bet, max_bet) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE enabled = VALUES(enabled), min_bet = VALUES(min_bet), max_bet = VALUES(max_bet)', [guildId, enabled ? 1 : 0, minBet, maxBet]);
        // "Wait between games", enforced by core/gambling-manager.js validateBet.
        if (cooldown !== undefined && String(cooldown).trim() !== '') {
            const cd = Math.min(3600, Math.max(0, parseInt(cooldown, 10) || 0));
            await pool.execute('UPDATE gambling_config SET cooldown_seconds = ? WHERE guild_id = ?', [cd, guildId]);
        }
        // The page always sends an empty "games" too; one loaded before the switches existed sends none, and none is changed.
        if (games !== undefined) await saveGameSwitches(guildId, [games].flat());
        return { success: 'Saved.' };
    });
}

export default { registerEconomyPageRoutes, shopItemFromForm };
