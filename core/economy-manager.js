import db from '../utils/db.js';
import logger from '../utils/logger.js';

/*
 * The server economy: wallets, the bank and everything under /economy earn, bank and social.
 *
 * Every change of a balance, here and in the games, the shop, heists, trades, polls and rewards, goes through changeBalance() (one
 * member) or changeBalances() (several at once). Nothing else writes user_economy (tests/economy-balance.test.js looks).
 */

// ============================================
// BALANCES
// ============================================

const WALLET_COLUMNS = 'id, guild_id, user_id, wallet, bank, bank_capacity, daily_streak, work_streak, last_daily, last_weekly, last_work, last_crime, last_rob, total_earned';

async function readWallet(conn, guildId, userId, { lock = false } = {}) {
    const [rows] = await conn.execute(
        `SELECT ${WALLET_COLUMNS} FROM user_economy WHERE guild_id = ? AND user_id = ?${lock ? ' FOR UPDATE' : ''}`,
        [guildId, userId]
    );
    const row = rows?.[0];
    return row ? { ...row, wallet: Number(row.wallet) || 0, bank: Number(row.bank) || 0, bank_capacity: Number(row.bank_capacity) || 0 } : null;
}

/**
 * Get a member's economy row; the first time, make it with the server's starting balance. Whatever pays or charges a member first
 * (a daily reward, a counting milestone, a lost bet) starts them with the same coins.
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {Object} config - Economy configuration
 * @param {Object} [opts] conn: a connection inside a transaction; lock: hold the row until that transaction ends
 * @returns {Promise<Object>} User economy data
 */
export async function getOrCreateUserEconomy(guildId, userId, config, { conn = db, lock = false } = {}) {
    const found = await readWallet(conn, guildId, userId, { lock });
    if (found) return found;

    // A saved starting balance of 0 is kept (the Economy page allows it); only a missing value is 1000.
    const savedStart = Number(config.starting_balance);
    const startingBalance = config.starting_balance !== null && config.starting_balance !== undefined && Number.isFinite(savedStart) && savedStart >= 0
        ? savedStart : 1000;
    // The Economy page's "Bank limit" (economy_config.max_bank_capacity); unset keeps 10x the starting balance,
    // or 10,000 when that is 0 (so members can still bank).
    const bankCapacity = Number(config.max_bank_capacity) > 0 ? Number(config.max_bank_capacity) : (startingBalance * 10 || 10000);

    // IGNORE: another command may have made the row a moment ago. Either way it is read back.
    await conn.execute(
        `INSERT IGNORE INTO user_economy (guild_id, user_id, wallet, bank, bank_capacity)
         VALUES (?, ?, ?, 0, ?)`,
        [guildId, userId, startingBalance, bankCapacity]
    );
    return readWallet(conn, guildId, userId, { lock });
}

/** Columns a change may set besides the amounts. */
const STAMPS = new Set(['last_daily', 'last_weekly', 'last_work', 'last_crime', 'last_rob', 'daily_streak', 'work_streak']);

async function applyChanges(conn, guildId, userIds, decide, config) {
    // Always locked in the same order, so two commands about the same two members cannot block each other.
    const rows = {};
    for (const id of userIds) rows[id] = await getOrCreateUserEconomy(guildId, id, config, { conn, lock: true });

    const changes = await decide(rows);
    for (const id of userIds) {
        const { wallet = 0, bank = 0, earned = 0, spent = 0, set = {} } = changes?.[id] || {};
        const row = rows[id];
        if (wallet < 0 && row.wallet + wallet < 0) throw new Error('Insufficient funds');
        if (bank < 0 && row.bank + bank < 0) throw new Error('Insufficient funds in bank');

        const parts = Object.entries({ wallet, bank, total_earned: earned, total_spent: spent }).filter(([, n]) => n)
            .map(([column, n]) => [`${column} = ${column} + ?`, n]);
        for (const [column, value] of Object.entries(set)) {
            if (!STAMPS.has(column)) throw new Error(`Not a column a balance change may set: ${column}`);
            parts.push([`${column} = ?`, value]);
        }
        if (parts.length) {
            await conn.execute(`UPDATE user_economy SET ${parts.map(([sql]) => sql).join(', ')} WHERE guild_id = ? AND user_id = ?`,
                [...parts.map(([, value]) => value), guildId, id]);
        }
        rows[id] = { ...row, ...set, before: row.wallet, wallet: row.wallet + wallet, bank: row.bank + bank };
    }
    return { rows, changes };
}

/**
 * Change the balances of several members together, or of none.
 *
 * One transaction locks their rows, `decide` looks at the real numbers and says what to add, and that is written before anybody else
 * can look. Two commands sent at the same moment wait for each other, so coins cannot be spent, claimed or won twice.
 *
 * @param {string[]} userIds
 * @param {(rows: Object<string, Object>) => Object<string, {wallet?: number, bank?: number, earned?: number, spent?: number, set?: Object, log?: Object}>} decide
 *        rows and answer are keyed by user id. wallet and bank: what is added (negative takes away; below zero is refused).
 *        earned, spent: what counts in the totals. set: cooldown stamps and streaks written with it (STAMPS).
 *        log: the ledger row, { type, text, amount?, userId?, itemId? }. Throw an Error to refuse: nothing changes and the member reads it.
 * @param {Object} [conn] a connection inside the caller's own transaction. The change is then part of that transaction, and the
 *        caller writes its ledger rows after its own commit.
 * @returns {Promise<Object<string, Object>>} the rows after the change; `before` is the wallet before it
 */
export async function changeBalances(guildId, userIds, decide, conn = null) {
    const ids = [...new Set(userIds.map(String))].sort();
    const config = await getEconomyConfig(guildId, conn || db);
    if (conn) return (await applyChanges(conn, guildId, ids, decide, config)).rows;

    // New members get their row before the transaction: two first commands at once would lock each other out inside one.
    for (const id of ids) await getOrCreateUserEconomy(guildId, id, config);

    const connection = await db.getConnection();
    let result;
    try {
        await connection.beginTransaction();
        result = await applyChanges(connection, guildId, ids, decide, config);
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }

    // The ledger comes after the commit: the coins have moved, so a failure here is logged and never shown to the member.
    for (const id of ids) {
        const log = result.changes?.[id]?.log;
        if (!log) continue;
        const { before, wallet } = result.rows[id];
        try {
            await logTransaction(guildId, id, log.type, log.amount ?? wallet - before, before, wallet, log.text ?? null, log.userId ?? null, log.itemId ?? null);
        } catch (error) {
            logger.error('[Economy] A balance changed but its ledger row failed', { guildId, userId: id, type: log.type, error: error.message });
        }
    }
    return result.rows;
}

/** changeBalances for one member. `change` is what to add, or a function of the locked row that says so (or throws to refuse). */
export async function changeBalance(guildId, userId, change, conn = null) {
    const id = String(userId);
    const rows = await changeBalances(guildId, [id], async (r) => ({ [id]: typeof change === 'function' ? await change(r[id]) : change }), conn);
    return rows[id];
}

/**
 * What a server that never saved the Economy page plays with, and what the page shows until it is saved.
 * The one set of defaults (H-668): the Economy page (dashboard/services/manage-sections.js passes these
 * to the template), the economy API and the economy_config column defaults (migration 443) all match it.
 */
export const ECONOMY_DEFAULTS = Object.freeze({
    enabled: true,
    currency_name: 'coins',
    currency_emoji: '💰',
    starting_balance: 1000,
    daily_amount: 500,
    weekly_amount: 3500,
    work_min_amount: 100,
    work_max_amount: 500,
    work_cooldown: 3600, // 1 hour in seconds
    crime_min_amount: 200,
    crime_max_amount: 1000,
    crime_success_rate: 0.6,
    crime_fine_multiplier: 0.5,
    rob_min_amount: 500,
    rob_max_amount: 5000,
    rob_success_rate: 0.4,
    rob_fine_amount: 1000,
    allow_gifting: true,
    allow_trading: true,
    max_bank_capacity: null,
});

/**
 * Get economy configuration for a guild
 * @param {string} guildId - Guild ID
 * @param {Object} [conn] - read it over this connection (inside a transaction, which should not wait for a second one)
 * @returns {Promise<Object>} Economy configuration
 */
export async function getEconomyConfig(guildId, conn = db) {
    const [rows] = await conn.execute(
        'SELECT guild_id, enabled, currency_name, currency_emoji, starting_balance, daily_amount, weekly_amount, work_min_amount, work_max_amount, work_cooldown, crime_min_amount, crime_max_amount, crime_success_rate, crime_fine_multiplier, rob_min_amount, rob_max_amount, rob_success_rate, rob_fine_amount, allow_gifting, allow_trading, max_bank_capacity FROM economy_config WHERE guild_id = ?',
        [guildId]
    );

    if (rows && rows.length > 0) {
        return rows[0];
    }

    // Never saved: the built-in defaults (the same ones the Economy page shows).
    return { ...ECONOMY_DEFAULTS };
}

/**
 * Whether the economy is switched on for a guild, as the dashboard's Economy toggle stores it.
 *   'enabled'      economy_config row with enabled = 1
 *   'disabled'     economy_config row with enabled = 0 — an admin turned it off
 *   'unconfigured' no row; /economy runs on the defaults above, as it always has
 * Member-run economy actions (/economy, heists, trades, poll bets) are refused only when
 * 'disabled'. Automatic payouts nobody asked for (achievement rewards) require 'enabled' — the
 * same rule the counting, hangman and trivia coin rewards use.
 * @param {string} guildId
 * @returns {Promise<'enabled'|'disabled'|'unconfigured'>}
 */
export async function economyStatus(guildId) {
    const [rows] = await db.execute('SELECT enabled FROM economy_config WHERE guild_id = ?', [guildId]);
    if (!rows || rows.length === 0) return 'unconfigured';
    return Number(rows[0].enabled) === 1 ? 'enabled' : 'disabled';
}

/** The message shown when a member-run economy action is refused because the economy is off. */
export const ECONOMY_DISABLED_MESSAGE = '❌ The economy is turned off on this server.';

/**
 * Log a transaction
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {string} type - Transaction type
 * @param {number} amount - Amount
 * @param {number} balanceBefore - Balance before transaction
 * @param {number} balanceAfter - Balance after transaction
 * @param {string|null} description - Transaction description
 * @param {string|null} relatedUserId - Related user ID
 * @param {number|null} relatedItemId - Related item ID
 */
export async function logTransaction(
    guildId,
    userId,
    type,
    amount,
    balanceBefore,
    balanceAfter,
    description = null,
    relatedUserId = null,
    relatedItemId = null
) {
    await db.execute(
        `INSERT INTO economy_transactions (guild_id, user_id, transaction_type, amount, balance_before, balance_after, description, related_user_id, related_item_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [guildId, userId, type, amount, balanceBefore, balanceAfter, description, relatedUserId, relatedItemId]
    );
    noteChallengeProgress(guildId, userId, type, amount);
}

/*
 * Daily challenges: "Earn 1000 coins" counts money earned (not gifts, admin grants or rewards, so a
 * challenge reward can't feed itself), and "Play 5 games" counts each gamble. Every earning path
 * writes its ledger row here, so this is the one place to report it. Imported lazily because
 * daily-challenges-manager imports this module.
 */
const EARNING_TYPES = new Set(['daily', 'weekly', 'work', 'crime', 'rob', 'gamble']);

function noteChallengeProgress(guildId, userId, type, amount) {
    const credits = [];
    if (EARNING_TYPES.has(type) && Number(amount) > 0) credits.push(['economy', Math.round(Number(amount))]);
    if (type === 'gamble') credits.push(['games', 1]);
    if (!credits.length) return;
    import('./daily-challenges-manager.js')
        .then(({ updateChallengeProgress }) =>
            Promise.all(credits.map(([challengeType, n]) => updateChallengeProgress(guildId, userId, challengeType, n))))
        .catch(err => logger.warn('[DailyChallenges] economy progress failed', { error: err.message }));
}

/**
 * Credit "earn N coins" daily-challenge progress for money won outside logTransaction's earning
 * types — a heist ledger row carries the gross payout (stake included), so the heist settles the
 * challenge with the net profit through here instead.
 */
export function noteEarnings(guildId, userId, amount) {
    const n = Math.round(Number(amount) || 0);
    if (n <= 0) return;
    import('./daily-challenges-manager.js')
        .then(({ updateChallengeProgress }) => updateChallengeProgress(guildId, userId, 'economy', n))
        .catch(err => logger.warn('[DailyChallenges] economy progress failed', { error: err.message }));
}

/**
 * Format money with currency emoji and name
 * @param {number} amount - Amount to format
 * @param {Object} config - Economy configuration
 * @returns {string} Formatted money string
 */
export function formatMoney(amount, config) {
    return `${config.currency_emoji} ${amount.toLocaleString()} ${config.currency_name}`;
}

// ============================================
// BALANCE OPERATIONS
// ============================================

/**
 * Get user balance
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @returns {Promise<Object>} User economy data
 */
export async function getBalance(guildId, userId) {
    const config = await getEconomyConfig(guildId);
    return await getOrCreateUserEconomy(guildId, userId, config);
}

/**
 * Add currency to user's wallet: rewards of every kind, and what an admin gives.
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} amount - Amount to add
 * @param {string} reason - Reason for addition
 * @param {Object} [log] - type of the ledger row ('reward', 'admin_give'), userId: the admin
 * @returns {Promise<Object>} Updated economy data
 */
export async function addCurrency(guildId, userId, amount, reason = 'Admin addition', { type = 'reward', userId: by = null } = {}) {
    return changeBalance(guildId, userId, { wallet: amount, earned: amount, log: { type, text: reason, userId: by } });
}

/**
 * Remove currency from user's wallet, at most what is in it.
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} amount - Amount to remove
 * @param {string} reason - Reason for removal
 * @param {Object} [log] - type of the ledger row ('fine', 'admin_take'), userId: the admin
 * @returns {Promise<Object>} Updated economy data; before - wallet is what was taken
 */
export async function removeCurrency(guildId, userId, amount, reason = 'Admin removal', { type = 'fine', userId: by = null } = {}) {
    return changeBalance(guildId, userId, (row) => {
        const taken = Math.min(amount, Math.max(0, row.wallet));
        return { wallet: -taken, log: taken > 0 ? { type, text: reason, userId: by } : null };
    });
}

/**
 * Transfer currency between users
 * @param {string} guildId - Guild ID
 * @param {string} senderId - Sender user ID
 * @param {string} receiverId - Receiver user ID
 * @param {number} amount - Amount to transfer
 * @returns {Promise<boolean>} Success status
 */
export async function transferCurrency(guildId, senderId, receiverId, amount) {
    const config = await getEconomyConfig(guildId);

    if (!config.allow_gifting) {
        throw new Error('Transfers are disabled in this server');
    }
    if (!Number.isInteger(amount) || amount < 1) {
        throw new Error('The amount has to be at least 1');
    }

    await changeBalances(guildId, [senderId, receiverId], (rows) => {
        if (amount > rows[senderId].wallet) throw new Error('Insufficient funds');
        return {
            [senderId]: { wallet: -amount, log: { type: 'transfer', text: `Transferred to user ${receiverId}`, userId: receiverId } },
            [receiverId]: { wallet: amount, earned: amount, log: { type: 'transfer', text: `Received from user ${senderId}`, userId: senderId } },
        };
    });
    return true;
}

// ============================================
// DAILY/WEEKLY REWARDS
// ============================================

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
/** Milliseconds since a stored time; Infinity when it never happened. */
const since = (time) => (time ? Date.now() - new Date(time).getTime() : Infinity);

/**
 * Claim daily reward
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @returns {Promise<Object>} Reward information
 */
export async function claimDaily(guildId, userId) {
    const config = await getEconomyConfig(guildId);
    const baseAmount = config.daily_amount;
    let streak, streakBonus;

    const after = await changeBalance(guildId, userId, (row) => {
        const hours = since(row.last_daily) / HOUR;
        if (hours < 24) throw new Error(`Already claimed! Come back in ${Math.ceil(24 - hours)} hours.`);

        // The streak goes on when the last claim was at most 48 hours ago
        streak = hours <= 48 ? row.daily_streak + 1 : 1;
        streakBonus = Math.min(streak * 50, 1000); // Max 1000 bonus
        const total = baseAmount + streakBonus;
        return {
            wallet: total, earned: total, set: { last_daily: new Date(), daily_streak: streak },
            log: { type: 'daily', text: `Daily reward with ${streak}x streak` },
        };
    });

    return { totalAmount: after.wallet - after.before, baseAmount, streakBonus, streak, newBalance: after.wallet };
}

/**
 * Claim weekly reward
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @returns {Promise<Object>} Reward information
 */
export async function claimWeekly(guildId, userId) {
    const { weekly_amount: amount } = await getEconomyConfig(guildId);

    const after = await changeBalance(guildId, userId, (row) => {
        const days = since(row.last_weekly) / (24 * HOUR);
        if (days < 7) throw new Error(`Already claimed! Come back in ${Math.ceil(7 - days)} days.`);
        return { wallet: amount, earned: amount, set: { last_weekly: new Date() }, log: { type: 'weekly', text: 'Weekly reward' } };
    });

    return { amount, newBalance: after.wallet };
}

// ============================================
// WORK COMMAND
// ============================================

const JOBS = [
    { name: 'Pizza Delivery', emoji: '🍕' },
    { name: 'Dog Walking', emoji: '🐕' },
    { name: 'Car Wash', emoji: '🚗' },
    { name: 'Lawn Mowing', emoji: '🌿' },
    { name: 'Grocery Bagging', emoji: '🛒' },
    { name: 'Package Delivery', emoji: '📦' },
    { name: 'Babysitting', emoji: '👶' },
    { name: 'Tutoring', emoji: '📚' }
];

/** A whole number between two settings, both included. */
const between = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = (list) => list[Math.floor(Math.random() * list.length)];

/**
 * Work for money
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @returns {Promise<Object>} Work result
 */
export async function work(guildId, userId) {
    const config = await getEconomyConfig(guildId);
    const job = pick(JOBS);
    const baseAmount = between(config.work_min_amount, config.work_max_amount);
    let streak, streakBonus;

    const after = await changeBalance(guildId, userId, (row) => {
        const waited = since(row.last_work);
        if (waited < config.work_cooldown * 1000) {
            throw new Error(`You're tired! Rest for ${Math.ceil((config.work_cooldown * 1000 - waited) / MINUTE)} more minutes before working again.`);
        }

        // Work streak bonus: 10 for every earlier shift. A whole day without work ends it, as with the daily reward.
        const earlier = waited <= 48 * HOUR ? row.work_streak : 0;
        streak = earlier + 1;
        streakBonus = Math.min(earlier * 10, 500);
        const total = baseAmount + streakBonus;
        return {
            wallet: total, earned: total, set: { last_work: new Date(), work_streak: streak },
            log: { type: 'work', text: `Worked as ${job.name}` },
        };
    });

    return { job, totalAmount: baseAmount + streakBonus, baseAmount, streakBonus, streak, newBalance: after.wallet };
}

// ============================================
// CRIME MECHANICS
// ============================================

// name: what was done; doing: what somebody is caught at
const CRIMES = [
    { name: 'Robbed a bank', doing: 'robbing a bank', emoji: '🏦' },
    { name: 'Stole a car', doing: 'stealing a car', emoji: '🚗' },
    { name: 'Pickpocketed someone', doing: 'pickpocketing someone', emoji: '👛' },
    { name: 'Sold contraband', doing: 'selling contraband', emoji: '📦' },
    { name: 'Hacked a system', doing: 'hacking a system', emoji: '💻' }
];

/**
 * Commit a crime
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @returns {Promise<Object>} Crime result
 */
export async function commitCrime(guildId, userId) {
    const config = await getEconomyConfig(guildId);
    const success = Math.random() < config.crime_success_rate;
    const crime = pick(CRIMES);
    const amount = between(config.crime_min_amount, config.crime_max_amount);

    const after = await changeBalance(guildId, userId, (row) => {
        // Check cooldown (30 minutes)
        const minutes = since(row.last_crime) / MINUTE;
        if (minutes < 30) throw new Error(`The heat is still on! Wait ${Math.ceil(30 - minutes)} more minutes before committing another crime.`);

        const set = { last_crime: new Date() };
        if (success) return { wallet: amount, earned: amount, set, log: { type: 'crime', text: `Successfully ${crime.name.toLowerCase()}` } };
        // Can't take more than they have
        const fine = Math.min(Math.floor(amount * config.crime_fine_multiplier), Math.max(0, row.wallet));
        return { wallet: -fine, set, log: { type: 'fine', text: `Caught ${crime.doing}` } };
    });

    return success
        ? { success, crime, amount, newBalance: after.wallet }
        : { success, crime, fine: after.before - after.wallet, newBalance: after.wallet };
}

/**
 * Rob another user
 * @param {string} guildId - Guild ID
 * @param {string} robberId - Robber user ID
 * @param {string} targetId - Target user ID
 * @returns {Promise<Object>} Rob result
 */
export async function robUser(guildId, robberId, targetId) {
    const config = await getEconomyConfig(guildId);
    const success = Math.random() < config.rob_success_rate;

    const rows = await changeBalances(guildId, [robberId, targetId], ({ [robberId]: robber, [targetId]: target }) => {
        const minutes = since(robber.last_rob) / MINUTE;
        if (minutes < 60) throw new Error(`You need to wait ${Math.ceil(60 - minutes)} more minutes before robbing again!`);

        // Target must have at least 500 in wallet
        if (target.wallet < 500) {
            throw new Error('Target doesn\'t have enough money in their wallet to rob! (Minimum: 500)');
        }

        const set = { last_rob: new Date() };
        if (!success) {
            const fine = Math.min(config.rob_fine_amount, Math.max(0, robber.wallet));
            return { [robberId]: { wallet: -fine, set, log: { type: 'fine', text: `Failed to rob user ${targetId}`, userId: targetId } } };
        }
        const maxSteal = Math.min(target.wallet, config.rob_max_amount);
        const stolen = between(Math.min(config.rob_min_amount, maxSteal), maxSteal);
        return {
            [robberId]: { wallet: stolen, earned: stolen, set, log: { type: 'rob', text: `Successfully robbed user ${targetId}`, userId: targetId } },
            [targetId]: { wallet: -stolen, log: { type: 'rob', text: `Robbed by user ${robberId}`, userId: robberId } },
        };
    });

    const { before, wallet } = rows[robberId];
    return success
        ? { success, stolenAmount: wallet - before, newBalance: wallet }
        : { success, fine: before - wallet, newBalance: wallet };
}

// ============================================
// BANK OPERATIONS
// ============================================

/**
 * Deposit money into bank
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} amount - Amount to deposit
 * @returns {Promise<Object>} Result
 */
export async function deposit(guildId, userId, amount) {
    const after = await changeBalance(guildId, userId, (row) => {
        if (amount > row.wallet) throw new Error('Insufficient funds in wallet');
        const space = Math.max(0, row.bank_capacity - row.bank);
        if (amount > space) throw new Error(`Your bank only has space for ${space} more!`);
        return { wallet: -amount, bank: amount };
    });
    return { amount, newWallet: after.wallet, newBank: after.bank };
}

/**
 * Withdraw money from bank
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} amount - Amount to withdraw
 * @returns {Promise<Object>} Result
 */
export async function withdraw(guildId, userId, amount) {
    const after = await changeBalance(guildId, userId, (row) => {
        if (amount > row.bank) throw new Error('Insufficient funds in bank');
        return { wallet: amount, bank: -amount };
    });
    return { amount, newWallet: after.wallet, newBank: after.bank };
}

// ============================================
// LEADERBOARD & TRANSACTIONS
// ============================================

/**
 * Get economy leaderboard
 * @param {string} guildId - Guild ID
 * @param {number} limit - Number of users to return
 * @returns {Promise<Array>} Leaderboard entries
 */
export async function getLeaderboard(guildId, limit = 10) {
    const [rows] = await db.execute(
        `SELECT user_id, wallet, bank, (wallet + bank) as net_worth
         FROM user_economy
         WHERE guild_id = ? AND user_id NOT IN (SELECT user_id FROM user_privacy_settings WHERE opt_out_leaderboards = 1)
         ORDER BY net_worth DESC
         LIMIT ?`,
        [guildId, limit]
    );

    return rows;
}

/**
 * Get user transactions
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} limit - Number of transactions to return
 * @returns {Promise<Array>} Transactions
 */
export async function getTransactions(guildId, userId, limit = 10) {
    const [rows] = await db.execute(
        `SELECT * FROM economy_transactions
         WHERE guild_id = ? AND user_id = ?
         ORDER BY created_at DESC
         LIMIT ?`,
        [guildId, userId, limit]
    );

    return rows;
}

// ============================================
// EXPORTS
// ============================================

export default {
    getOrCreateUserEconomy,
    changeBalance,
    changeBalances,
    getEconomyConfig,
    economyStatus,
    noteEarnings,
    logTransaction,
    formatMoney,
    getBalance,
    addCurrency,
    removeCurrency,
    transferCurrency,
    claimDaily,
    claimWeekly,
    work,
    commitCrime,
    robUser,
    deposit,
    withdraw,
    getLeaderboard,
    getTransactions
};
