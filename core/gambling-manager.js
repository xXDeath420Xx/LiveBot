/*
 * /economy gamble: coin flip, dice, slots, roulette, high or low, and blackjack with Hit and Stand (core/gambling-blackjack.js).
 *
 * RULES holds the games themselves: what comes up and how many times the bet it pays back. Over many plays every game gives back what
 * it takes at most, most of them a little less (tests/gambling-odds.test.js works that out and plays it). playRound() does everything
 * around them: the server's limits and switches, the wallet, and the history, which stores the same thing for every game: win_amount is
 * what was paid back in all, the bet included. 0 is a loss, the bet itself a draw, more than the bet a win.
 */
import db from '../utils/db.js';
import logger from '../utils/logger.js';
import { getOrCreateUserEconomy, changeBalance, getEconomyConfig, formatMoney } from './economy-manager.js';

// ============================================
// THE GAMES
// ============================================

const pick = (list, rng) => list[Math.floor(rng() * list.length)];

// How often each symbol comes up on a reel (of 100), and what three of it pay
const REELS = [
    { symbol: '🍒', weight: 30, triple: 4 },
    { symbol: '🍋', weight: 25, triple: 4 },
    { symbol: '🍊', weight: 20, triple: 4 },
    { symbol: '🍇', weight: 15, triple: 4 },
    { symbol: '🔔', weight: 7, triple: 10, text: 'BELLS! Triple match!' },
    { symbol: '💎', weight: 2, triple: 20, text: 'DIAMONDS! Three in a row!' },
    { symbol: '7️⃣', weight: 1, triple: 50, text: 'JACKPOT! Three 7s!' },
];
const PAIR = 1.5;
function reel(rng) {
    let r = rng() * 100;
    for (const x of REELS) { r -= x.weight; if (r < 0) return x; }
    return REELS[0];
}

const RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const WHEEL = {
    red: { pays: 2, hit: (n) => RED.has(n) },
    black: { pays: 2, hit: (n) => n !== 0 && !RED.has(n) },
    green: { pays: 35, hit: (n) => n === 0 },
    odd: { pays: 2, hit: (n) => n % 2 === 1 },
    even: { pays: 2, hit: (n) => n !== 0 && n % 2 === 0 },
};

/** game -> (choice, rng) => { multiplier: times the bet paid back, result: for the history, ...what the reply shows } */
export const RULES = Object.freeze({
    coinflip(choice, rng = Math.random) {
        const side = rng() < 0.5 ? 'heads' : 'tails';
        return { multiplier: side === String(choice).toLowerCase() ? 2 : 0, result: side, side, userChoice: choice };
    },
    dice(prediction, rng = Math.random) {
        if (!(prediction >= 2 && prediction <= 12)) throw new Error('Prediction must be between 2 and 12');
        const dice1 = Math.floor(rng() * 6) + 1;
        const dice2 = Math.floor(rng() * 6) + 1;
        const total = dice1 + dice2;
        return { multiplier: total === prediction ? 6 : 0, result: `${dice1}+${dice2}=${total}`, dice1, dice2, total, prediction };
    },
    slots(_, rng = Math.random) {
        const [a, b, c] = [reel(rng), reel(rng), reel(rng)];
        const [slot1, slot2, slot3] = [a.symbol, b.symbol, c.symbol];
        const triple = a === b && b === c;
        const pair = !triple && (a === b || b === c || a === c);
        return {
            multiplier: triple ? a.triple : pair ? PAIR : 0, result: `${slot1}${slot2}${slot3}`, slot1, slot2, slot3,
            resultText: triple ? a.text || 'Triple match!' : pair ? 'Two in a row!' : 'No match',
        };
    },
    roulette(betType, rng = Math.random) {
        const bet = WHEEL[String(betType).toLowerCase()];
        if (!bet) throw new Error('Invalid bet type. Choose: red, black, green, odd, or even');
        const number = Math.floor(rng() * 37);   // 0-36, 0 is green
        const color = number === 0 ? 'Green' : RED.has(number) ? 'Red' : 'Black';
        return {
            multiplier: bet.hit(number) ? bet.pays : 0, result: `${number} (${betType})`, number, betType, color,
            colorEmoji: { Green: '🟢', Red: '🔴', Black: '⚫' }[color], oddEven: number === 0 ? '' : number % 2 ? 'Odd' : 'Even',
        };
    },
    highlow(guess, rng = Math.random) {
        const number = Math.floor(rng() * 100) + 1;
        const actualResult = number > 50 ? 'high' : 'low';
        return { multiplier: String(guess).toLowerCase() === actualResult ? 1.9 : 0, result: `${number} (${guess})`, number, guess, actualResult };
    },
});

/** Every gambling game, and what it is called in replies and in the member's transaction list. */
export const GAMES = Object.freeze({ coinflip: 'Coinflip', dice: 'Dice', slots: 'Slots', roulette: 'Roulette', highlow: 'High/Low', blackjack: 'Blackjack' });

// ============================================
// THE SERVER'S SETTINGS
// ============================================

/**
 * Get gambling configuration for a guild
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object>} Gambling configuration
 */
export async function getGamblingConfig(guildId) {
    const [rows] = await db.execute(
        'SELECT * FROM gambling_config WHERE guild_id = ?',
        [guildId]
    );

    if (rows && rows.length > 0) {
        // The dashboard saves the limits as max_bet / min_bet; the games read max_bet_amount
        const row = rows[0];
        return {
            ...row,
            max_bet_amount: Number(row.max_bet ?? 10000),
            min_bet: Number(row.min_bet ?? 1)
        };
    }

    // Return default config
    return {
        enabled: true,
        max_bet_amount: 10000,
        min_bet: 1,
        cooldown_seconds: 5
    };
}

/** Whether a game is open: its switch on the Gambling page (gambling_config.<game>_enabled). On until somebody switches it off. */
export const gameIsOn = (gamblingConfig, game) => Number(gamblingConfig?.[`${game}_enabled`] ?? 1) !== 0;

/** Save the switches of the Gambling page: `on` lists the games that are open. The server has its row already (the limits are saved first). */
export async function saveGameSwitches(guildId, on) {
    const save = (games) => db.execute(`UPDATE gambling_config SET ${games.map((g) => `${g}_enabled = ?`).join(', ')} WHERE guild_id = ?`,
        [...games.map((g) => (on.includes(g) ? 1 : 0)), guildId]);
    const games = Object.keys(GAMES);
    try { await save(games); } catch (error) {
        if (error?.code !== 'ER_BAD_FIELD_ERROR') throw error;
        await save(games.filter((g) => g !== 'highlow'));   // its column comes with migration 675
    }
}

/**
 * Validate gambling bet
 * @param {Object} userEconomy - User economy data
 * @param {number} betAmount - Bet amount
 * @param {Object} config - Economy config
 * @param {Object} gamblingConfig - Gambling config
 * @throws {Error} If bet is invalid
 */
function validateBet(userEconomy, betAmount, config, gamblingConfig) {
    if (betAmount > userEconomy.wallet) {
        throw new Error(`You don't have enough ${config.currency_name}! You only have ${formatMoney(userEconomy.wallet, config)}.`);
    }

    if (betAmount > gamblingConfig.max_bet_amount) {
        throw new Error(`Maximum bet amount is ${formatMoney(gamblingConfig.max_bet_amount, config)}!`);
    }

    if (!Number.isInteger(betAmount) || betAmount < 1) {
        throw new Error('Bet amount must be at least 1!');
    }

    if (gamblingConfig.min_bet && betAmount < gamblingConfig.min_bet) {
        throw new Error(`Minimum bet amount is ${formatMoney(gamblingConfig.min_bet, config)}!`);
    }

    // "Wait between games" on the Gambling page (gambling_config.cooldown_seconds). Only for servers that
    // saved their settings (a real row has guild_id): the built-in defaults never enforced a wait.
    const cooldown = gamblingConfig.guild_id ? Number(gamblingConfig.cooldown_seconds) || 0 : 0;
    if (cooldown > 0 && userEconomy.guild_id && userEconomy.user_id) {
        const key = `${userEconomy.guild_id}:${userEconomy.user_id}`;
        const waitMs = (lastGameAt.get(key) || 0) + cooldown * 1000 - Date.now();
        if (waitMs > 0) throw new Error(`Wait ${Math.ceil(waitMs / 1000)}s before your next game.`);
        lastGameAt.set(key, Date.now());
        if (lastGameAt.size > 5000) {
            const cutoff = Date.now() - 3600 * 1000;
            for (const [k, t] of lastGameAt) if (t < cutoff) lastGameAt.delete(k);
        }
    }
}
/** guild:user -> when their last game started, for the cooldown above. */
const lastGameAt = new Map();

/** Whether this member may bet this much on this game here now; throws the sentence that says why not. Returns the economy's settings. */
export async function checkBet(guildId, userId, betAmount, game) {
    const config = await getEconomyConfig(guildId);
    const gamblingConfig = await getGamblingConfig(guildId);
    if (!Number(gamblingConfig.enabled)) throw new Error('Gambling is disabled in this server');
    if (!gameIsOn(gamblingConfig, game)) throw new Error(`${GAMES[game]} is switched off in this server`);
    validateBet(await getOrCreateUserEconomy(guildId, userId, config), betAmount, config, gamblingConfig);
    return config;
}

// ============================================
// PLAYING
// ============================================

/** One row in the history. Runs after the wallet has already changed: a failure here must never reach the player. */
export async function logGamble(guildId, userId, gameType, betAmount, payout, result) {
    try {
        await db.execute(
            `INSERT INTO gambling_history (guild_id, user_id, game_type, bet_amount, win_amount, result)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [guildId, userId, gameType, betAmount, payout, String(result).slice(0, 255)]
        );
    } catch (error) {
        logger.error('[Gambling] Failed to log gambling history', { error: error.message, guildId, userId, gameType, betAmount, payout });
    }
}

/** "Slots (🍒🍒🍋) - Won" */
export const ledgerText = (gameType, result, bet, payout) => `${GAMES[gameType]} (${result}) - ${payout > bet ? 'Won' : payout === bet ? 'Draw' : 'Lost'}`;

/** The refusal when the coins of a bet are gone by the time it is settled: two games started at once can't stake the same ones. */
export function coverBet(row, betAmount, config) {
    if (row.wallet < betAmount) throw new Error(`You don't have enough ${config.currency_name} to cover that bet anymore.`);
}

/**
 * Play one round of an instant game.
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {string} gameType - a key of RULES
 * @param {number} betAmount - Bet amount
 * @param {*} choice - what the member bet on, for the games that ask
 * @returns {Promise<Object>} what came up, plus won, betAmount, winAmount (paid back in all), netChange, newBalance
 */
async function playRound(guildId, userId, gameType, betAmount, choice) {
    const config = await checkBet(guildId, userId, betAmount, gameType);
    const round = RULES[gameType](choice);
    const payout = Math.floor(betAmount * round.multiplier);
    const netChange = payout - betAmount;

    const after = await changeBalance(guildId, userId, (row) => {
        coverBet(row, betAmount, config);
        return { wallet: netChange, earned: Math.max(0, netChange), log: { type: 'gamble', text: ledgerText(gameType, round.result, betAmount, payout) } };
    });
    await logGamble(guildId, userId, gameType, betAmount, payout, round.result);

    return { ...round, won: payout > betAmount, betAmount, winAmount: payout, netChange, newBalance: after.wallet };
}

export const playCoinflip = (guildId, userId, betAmount, userChoice) => playRound(guildId, userId, 'coinflip', betAmount, userChoice);
export const playDice = (guildId, userId, betAmount, prediction) => playRound(guildId, userId, 'dice', betAmount, prediction);
export const playSlots = (guildId, userId, betAmount) => playRound(guildId, userId, 'slots', betAmount);
export const playRoulette = (guildId, userId, betAmount, betType) => playRound(guildId, userId, 'roulette', betAmount, betType);
export const playHighLow = (guildId, userId, betAmount, guess) => playRound(guildId, userId, 'highlow', betAmount, guess);

// ============================================
// GAMBLING STATS
// ============================================

/**
 * A member's gambling statistics, one row per game. The database adds amounts up to text; these are numbers.
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @returns {Promise<Array<Object>>} game_type, total_games, wins, draws, losses, total_bet, total_won, net_profit
 */
export async function getGamblingStats(guildId, userId) {
    const [rows] = await db.execute(
        `SELECT game_type,
                COUNT(*) AS total_games,
                SUM(bet_amount) AS total_bet,
                SUM(win_amount) AS total_won,
                COUNT(CASE WHEN win_amount > bet_amount THEN 1 END) AS wins,
                COUNT(CASE WHEN win_amount = bet_amount THEN 1 END) AS draws
         FROM gambling_history
         WHERE guild_id = ? AND user_id = ?
         GROUP BY game_type`,
        [guildId, userId]
    );

    return rows.map((r) => {
        const n = Object.fromEntries(['total_games', 'total_bet', 'total_won', 'wins', 'draws'].map((k) => [k, Number(r[k]) || 0]));
        return { game_type: r.game_type, ...n, losses: n.total_games - n.wins - n.draws, net_profit: n.total_won - n.total_bet };
    });
}

// ============================================
// EXPORTS
// ============================================

export default {
    getGamblingConfig,
    playCoinflip,
    playDice,
    playSlots,
    playRoulette,
    playHighLow,
    getGamblingStats
};
