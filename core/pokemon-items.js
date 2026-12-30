/*
 * What Pokecoins buy in /pokemon, and what the things are for: balls are thrown on adventures, a Rare Candy raises a Pokémon by one level, and
 * an Evolution Stone evolves the kinds that do not evolve by level (in the main games those need a stone, a trade or a good friend).
 * Everything a member has lies in their user_inventory row.
 *
 * Every function answers { ok: true, ... } or { ok: false, why: 'a sentence for the member' }.
 */
import db from '../utils/db.js';
import { BALLS, evolutionMoves, learnMoves, movesLearnedBetween, parseMoves, sameName } from './pokemon-logic.js';
import { hold, inTransaction, no, NOT_YOURS } from './pokemon-trades.js';

const ball = (key, price, what) => ({ ...BALLS.find((b) => b.key === key), price, what });
/** /pokemon daily gives 500 Pokecoins: a stone is a day, a level half a day. A Master Ball is only ever found. */
export const SHOP = Object.freeze([
    ball('pokeball', 50, 'For the wild Pokemon you meet on `/pokemon adventure`.'),
    ball('greatball', 150, 'Catches one and a half times as well as a Poké Ball.'),
    ball('ultraball', 300, 'Catches twice as well as a Poké Ball.'),
    { key: 'candy', column: 'rare_candies', name: 'Rare Candy', plural: 'Rare Candies', price: 250, what: 'One level for one of your Pokemon, with `/pokemon candy`.' },
    { key: 'stone', column: 'evolution_stones', name: 'Evolution Stone', plural: 'Evolution Stones', price: 500, what: 'For `/pokemon evolve`, when a kind does not evolve by level, like Pikachu or Eevee.' },
]);
const [CANDY, STONE] = ['candy', 'stone'].map((key) => SHOP.find((i) => i.key === key));

/** "1 Rare Candy", "3 Rare Candies". */
export const amountOf = (n, item) => `${n} ${Number(n) === 1 ? item.name : item.plural}`;
const buyWith = (item) => `\`/pokemon shop item:${item.name}\` buys one for ${item.price} Pokecoins.`;

/** A member's things; those of somebody who has none yet are made on the way. */
export async function inventory({ guildId, userId }, conn = db) {
    await conn.execute('INSERT IGNORE INTO user_inventory (user_id, guild_id) VALUES (?, ?)', [userId, guildId]);
    const [[row]] = await conn.execute('SELECT * FROM user_inventory WHERE user_id = ? AND guild_id = ?', [userId, guildId]);
    return row;
}

/** Until migration 676 has run there is no column for the stones. */
const notYet = (error) => { if (error?.code === 'ER_BAD_FIELD_ERROR') return no('Evolution Stones are not here yet. Try again in a few minutes.'); throw error; };

/** Take things out of an inventory. True when there were enough. */
async function take(conn, { guildId, userId }, item, amount) {
    const [r] = await conn.execute(`UPDATE user_inventory SET ${item.column} = ${item.column} - ? WHERE user_id = ? AND guild_id = ? AND ${item.column} >= ?`, [amount, userId, guildId, amount]);
    return r.affectedRows === 1;
}

export const buy = (order) => pay(order).catch(notYet);
async function pay({ guildId, userId, key, amount = 1 }) {
    const item = SHOP.find((i) => i.key === key);
    if (!item) return no('The shop does not have that. `/pokemon shop` shows what it has.');
    const price = item.price * amount;
    const before = await inventory({ guildId, userId });
    const [paid] = await db.execute(
        `UPDATE user_inventory SET pokecoins = pokecoins - ?, ${item.column} = ${item.column} + ? WHERE user_id = ? AND guild_id = ? AND pokecoins >= ?`,
        [price, amount, userId, guildId, price]);
    if (!paid.affectedRows) return no(`${amountOf(amount, item)} cost${amount === 1 ? 's' : ''} ${price} Pokecoins, and you have ${before.pokecoins}. \`/pokemon daily\` gives 500 every day.`);
    const now = await inventory({ guildId, userId });
    return { ok: true, item, amount, price, coins: now.pokecoins, has: now[item.column] };
}

/** A Pokémon with a moveset of its own learns these moves; an older one, which has none, stays as it is. */
async function teach(conn, pokemon, names) {
    const known = parseMoves(pokemon.moves);
    const r = known ? learnMoves(known, names) : { learned: [], forgotten: [] };
    if (r.learned.length) await conn.execute('UPDATE user_pokemon SET moves = ? WHERE id = ?', [JSON.stringify(r.moves), pokemon.id]);
    return { learned: r.learned, forgotten: r.forgotten };
}

const mine = (p, { guildId, userId }) => p?.user_id === userId && p.guild_id === guildId;

/** Rare Candies for a Pokémon: one level each. */
export const feed = ({ guildId, userId, id, amount = 1 }) => inTransaction(async (conn) => {
    const p = await hold(conn, id);
    if (!mine(p, { guildId, userId })) return no(NOT_YOURS);
    if (!await take(conn, { guildId, userId }, CANDY, amount)) {
        const has = Number((await inventory({ guildId, userId }, conn)).rare_candies);
        return no(`You have ${has ? `only ${amountOf(has, CANDY)}` : 'no Rare Candies'}. ${buyWith(CANDY)}`);
    }
    await conn.execute('UPDATE user_pokemon SET level = level + ? WHERE id = ?', [amount, id]);
    const level = p.level + amount;
    return { ok: true, pokemon: p, level, ...await teach(conn, p, movesLearnedBetween(p.pokemon_id, p.level, level)) };
});

/** Evolve a Pokémon. `into` says what it becomes, where a kind has a choice. */
export const evolve = ({ guildId, userId, id, into = null }) => inTransaction(async (conn) => {
    const p = await hold(conn, id);
    if (!mine(p, { guildId, userId })) return no(NOT_YOURS);
    const [[kind]] = await conn.execute('SELECT id, name, evolution_to, evolution_level FROM pokemon_data WHERE id = ?', [p.pokemon_id]);
    // evolution_to names one, evolution_from all of them; baby forms are only in evolution_to.
    const [forms] = await conn.execute('SELECT id, name FROM pokemon_data WHERE evolution_from = ? OR id = ? ORDER BY id', [kind.id, kind.evolution_to ?? 0]);
    if (!forms.length) return no(`${kind.name} cannot evolve!`);
    if (p.level < (kind.evolution_level || 0)) return no(`${kind.name} needs to be level ${kind.evolution_level} to evolve! (Current: ${p.level})`);

    // Said before the choice, so that nobody chooses first and hears of the stone afterwards.
    const needsStone = no(`${kind.name} needs an Evolution Stone to evolve, and you have none: ${buyWith(STONE)}`);
    if (!kind.evolution_level && !(Number((await inventory({ guildId, userId }, conn)).evolution_stones) > 0)) return needsStone;

    const to = into ? forms.find((f) => sameName(into, f.name)) : forms.length === 1 ? forms[0] : null;
    const names = forms.map((f) => f.name);
    if (!to) return no(`${kind.name} can become ${names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : names[0]}. Say which: \`/pokemon evolve number:${id} into:${names[0]}\``);
    if (!kind.evolution_level && !await take(conn, { guildId, userId }, STONE, 1)) return needsStone;
    await conn.execute('UPDATE user_pokemon SET pokemon_id = ? WHERE id = ?', [to.id, id]);
    return { ok: true, from: kind.name, to: to.name, stone: !kind.evolution_level, ...await teach(conn, p, evolutionMoves(to.id)) };
}).catch(notYet);

export default { SHOP, amountOf, inventory, buy, feed, evolve };
