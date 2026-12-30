/*
 * The Pokémon market (pokemon_market) and trades (pokemon_trades), for /pokemon market and /pokemon trade.
 *
 * A Pokémon changes hands only inside one transaction that locks it and looks again at who owns it, so it can be listed once, sold once
 * and never be taken from somebody who got it in the meantime. A trade lives in its row and not in memory: a restart keeps it. It begins
 * when the partner accepts, and changing an offer takes both confirmations back.
 *
 * Every function answers { ok: true, ... } or { ok: false, why: 'a sentence for the member' }.
 */
import db from '../utils/db.js';

export const no = (why) => ({ ok: false, why });
export const NOT_YOURS = 'You don\'t own a Pokemon with that number.';
/** Whoever does not answer within a day is not in a trade any more. */
const OPEN = "status = 'pending' AND created_at > NOW() - INTERVAL 1 DAY";

/** Shared with core/pokemon-items.js: what `run` does counts as a whole, or not at all. */
export async function inTransaction(run) {
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const result = await run(conn);
        // A refusal has nothing to keep, except what `run` asks for (a listing that turned out to be stale).
        if (result.ok || result.keep) await conn.commit(); else await conn.rollback();
        return result;
    } catch (error) {
        await conn.rollback();
        throw error;
    } finally {
        conn.release();
    }
}

/** A Pokémon with its species name, held until the transaction ends. */
export async function hold(conn, id) {
    const [[row]] = await conn.execute('SELECT id, user_id, guild_id, pokemon_id, nickname, level, moves, is_selected FROM user_pokemon WHERE id = ? FOR UPDATE', [id]);
    if (!row) return null;
    const [[species]] = await conn.execute('SELECT name FROM pokemon_data WHERE id = ?', [row.pokemon_id]);
    return { ...row, name: species?.name || 'Pokémon' };
}

/** Give a held Pokémon to somebody. It arrives neither selected nor favourite, and off the market. */
async function handOver(conn, id, userId) {
    await conn.execute('UPDATE user_pokemon SET user_id = ?, is_selected = 0, is_favorite = 0 WHERE id = ?', [userId, id]);
    await conn.execute('DELETE FROM pokemon_market WHERE user_pokemon_id = ?', [id]);
}

/** The Pokémon `id` when this member can give it away here, else the reason. */
async function owned(conn, { guildId, userId, id }) {
    const p = await hold(conn, id);
    if (!p || p.user_id !== userId || p.guild_id !== guildId) return no(NOT_YOURS);
    if (Number(p.is_selected)) return no(`${p.name} is your selected Pokemon. Select a different one first.`);
    return { ok: true, pokemon: p };
}

// ── The market ──────────────────────────────────────────────────────────────

/** Everything for sale in a server, newest first; only what the seller still owns. */
export async function listings(guildId) {
    const [rows] = await db.execute(
        `SELECT pm.*, pd.name, pd.type1, pd.type2, up.level, up.is_shiny
           FROM pokemon_market pm
           JOIN user_pokemon up ON pm.user_pokemon_id = up.id
           JOIN pokemon_data pd ON up.pokemon_id = pd.id
          WHERE pm.guild_id = ? AND up.user_id = pm.seller_user_id
          ORDER BY pm.listed_at DESC`,
        [guildId]);
    return rows;
}

export const sell = ({ guildId, userId, id, price }) => inTransaction(async (conn) => {
    const mine = await owned(conn, { guildId, userId, id });
    if (!mine.ok) return mine;
    const [[listed]] = await conn.execute('SELECT id, price FROM pokemon_market WHERE user_pokemon_id = ? FOR UPDATE', [id]);
    if (listed) return no(`${mine.pokemon.name} is already for sale, as listing #${listed.id} for ${listed.price} Pokecoins. To change the price, take it off with \`/pokemon market remove listing_id:${listed.id}\` and list it again.`);
    const [r] = await conn.execute('INSERT INTO pokemon_market (seller_user_id, guild_id, user_pokemon_id, price) VALUES (?, ?, ?, ?)', [userId, guildId, id, price]);
    return { ok: true, pokemon: mine.pokemon, listingId: r.insertId };
});

/** Take a listing off the market: the seller, or staff (anyStaff). */
export const takeOff = ({ guildId, userId, listingId, anyStaff = false }) => inTransaction(async (conn) => {
    const [[l]] = await conn.execute('SELECT id, seller_user_id, user_pokemon_id FROM pokemon_market WHERE id = ? AND guild_id = ? FOR UPDATE', [listingId, guildId]);
    if (!l) return no('That listing doesn\'t exist!');
    if (l.seller_user_id !== userId && !anyStaff) return no('That is not your listing.');
    const p = await hold(conn, l.user_pokemon_id);
    await conn.execute('DELETE FROM pokemon_market WHERE id = ?', [l.id]);
    return { ok: true, pokemon: p };
});

export const buy = ({ guildId, userId, listingId }) => inTransaction(async (conn) => {
    const [[l]] = await conn.execute('SELECT id, seller_user_id, user_pokemon_id, price FROM pokemon_market WHERE id = ? AND guild_id = ? FOR UPDATE', [listingId, guildId]);
    if (!l) return no('That listing doesn\'t exist!');
    if (l.seller_user_id === userId) return no(`You cannot buy your own listing! \`/pokemon market remove listing_id:${l.id}\` takes it off the market.`);
    const p = await hold(conn, l.user_pokemon_id);
    if (!p || p.user_id !== l.seller_user_id) {
        await conn.execute('DELETE FROM pokemon_market WHERE id = ?', [l.id]);
        return { ...no('The seller doesn\'t have that Pokemon any more, so the listing is gone. You paid nothing.'), keep: true };
    }

    const price = Number(l.price);
    const [paid] = await conn.execute('UPDATE user_inventory SET pokecoins = pokecoins - ? WHERE user_id = ? AND guild_id = ? AND pokecoins >= ?', [price, userId, guildId, price]);
    if (!paid.affectedRows) {
        const [[inv]] = await conn.execute('SELECT pokecoins FROM user_inventory WHERE user_id = ? AND guild_id = ?', [userId, guildId]);
        return no(`You don't have enough Pokecoins! Need ${price}, have ${inv?.pokecoins || 0}.`);
    }
    await conn.execute(`INSERT INTO user_inventory (user_id, guild_id, pokecoins) VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE pokecoins = pokecoins + VALUES(pokecoins)`, [l.seller_user_id, guildId, price]);
    await handOver(conn, p.id, userId);
    return { ok: true, pokemon: p, price, sellerId: l.seller_user_id };
});

// ── Trades ──────────────────────────────────────────────────────────────────

/** The trade this member is in, or null. */
export async function tradeOf(guildId, userId, conn = db, lock = false) {
    const [[t]] = await conn.execute(
        `SELECT id, guild_id, user1_id, user2_id, user1_pokemon_id, user2_pokemon_id, user1_accepted, user2_accepted
           FROM pokemon_trades WHERE guild_id = ? AND ${OPEN} AND (user1_id = ? OR user2_id = ?) ORDER BY id DESC LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
        [guildId, userId, userId]);
    return t || null;
}

/** The partner said yes: the trade begins. */
export const begin = ({ guildId, userId, partnerId }) => inTransaction(async (conn) => {
    for (const [id, who] of [[userId, 'The other trainer is'], [partnerId, 'You are']]) {
        if (await tradeOf(guildId, id, conn, true)) return no(`${who} already in a trade. It ends with \`/pokemon trade confirm\` or \`/pokemon trade cancel\`.`);
    }
    const [r] = await conn.execute("INSERT INTO pokemon_trades (guild_id, user1_id, user2_id, status) VALUES (?, ?, ?, 'pending')", [guildId, userId, partnerId]);
    return { ok: true, tradeId: r.insertId };
});

const NOT_IN_ONE = 'You don\'t have an active trade! Use /pokemon trade start first.';
/** Which columns are this member's, and which the other's. */
const seats = (t, userId) => (t.user1_id === userId ? ['user1', 'user2'] : ['user2', 'user1']);

/** Put a Pokémon in, or another one in its place. Whatever was confirmed before was about other terms, so both confirm again. */
export const offer = ({ guildId, userId, id }) => inTransaction(async (conn) => {
    const t = await tradeOf(guildId, userId, conn, true);
    if (!t) return no(NOT_IN_ONE);
    const mine = await owned(conn, { guildId, userId, id });
    if (!mine.ok) return mine;
    const [[listed]] = await conn.execute('SELECT id FROM pokemon_market WHERE user_pokemon_id = ?', [id]);
    if (listed) return no(`${mine.pokemon.name} is for sale. Take it off the market first with \`/pokemon market remove listing_id:${listed.id}\`.`);
    const [me, other] = seats(t, userId);
    await conn.execute(`UPDATE pokemon_trades SET ${me}_pokemon_id = ?, user1_accepted = 0, user2_accepted = 0 WHERE id = ?`, [id, t.id]);
    return { ok: true, pokemon: mine.pokemon, hadConfirmed: !!Number(t[`${other}_accepted`]), otherId: t[`${other}_id`], complete: !!t[`${other}_pokemon_id`] };
});

/** Agree to the offers as they are now. The second of the two makes them change hands. */
export const confirm = ({ guildId, userId }) => inTransaction(async (conn) => {
    const t = await tradeOf(guildId, userId, conn, true);
    if (!t) return no('You don\'t have an active trade!');
    if (!t.user1_pokemon_id || !t.user2_pokemon_id) return no('Both users must offer a Pokemon before confirming!');
    const [me, other] = seats(t, userId);

    // Lower number first, in every transaction, so two trades about the same Pokémon cannot block each other.
    const held = {};
    for (const id of [Number(t.user1_pokemon_id), Number(t.user2_pokemon_id)].sort((a, b) => a - b)) held[id] = await hold(conn, id);
    const [mine, theirs] = [held[t[`${me}_pokemon_id`]], held[t[`${other}_pokemon_id`]]];
    for (const [p, owner, column] of [[mine, userId, me], [theirs, t[`${other}_id`], other]]) {
        if (p && p.user_id === owner && p.guild_id === guildId) continue;
        await conn.execute(`UPDATE pokemon_trades SET ${column}_pokemon_id = NULL, user1_accepted = 0, user2_accepted = 0 WHERE id = ?`, [t.id]);
        return { ...no(`${column === me ? 'You don\'t' : 'The other trainer doesn\'t'} have ${p ? p.name : 'that Pokemon'} any more. Offer another one with \`/pokemon trade offer\`.`), keep: true };
    }

    if (!Number(t[`${other}_accepted`])) {
        await conn.execute(`UPDATE pokemon_trades SET ${me}_accepted = 1 WHERE id = ?`, [t.id]);
        return { ok: true, done: false, gives: mine, gets: theirs, otherId: t[`${other}_id`] };
    }
    await handOver(conn, mine.id, t[`${other}_id`]);
    await handOver(conn, theirs.id, userId);
    await conn.execute("UPDATE pokemon_trades SET status = 'completed', user1_accepted = 1, user2_accepted = 1, completed_at = NOW() WHERE id = ?", [t.id]);
    return { ok: true, done: true, gives: mine, gets: theirs, otherId: t[`${other}_id`] };
});

export const cancel = ({ guildId, userId }) => inTransaction(async (conn) => {
    const t = await tradeOf(guildId, userId, conn, true);
    if (!t) return no('You don\'t have an active trade!');
    await conn.execute("UPDATE pokemon_trades SET status = 'cancelled' WHERE id = ?", [t.id]);
    return { ok: true, otherId: t[`${seats(t, userId)[1]}_id`] };
});

export default { listings, sell, takeOff, buy, tradeOf, begin, offer, confirm, cancel };
