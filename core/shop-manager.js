import db from '../utils/db.js';
import logger from '../utils/logger.js';
import { getOrCreateUserEconomy, changeBalance, getEconomyConfig, formatMoney, logTransaction } from './economy-manager.js';

// Shop items a member owns live in `shop_inventory` (guild_id, user_id, item_id, quantity, use_count,
// last_used, is_equipped; UNIQUE guild_id+user_id+item_id). `user_inventory` is the Pokémon wallet and
// must never be touched from here.

/**
 * Record an economy_transactions row without letting a logging failure surface after money moved.
 */
async function safeLogTransaction(...args) {
    try {
        await logTransaction(...args);
    } catch (error) {
        logger.error('[Shop] Failed to log economy transaction', { error: error.message, guildId: args[0], userId: args[1], type: args[2], amount: args[3] });
    }
}

// ============================================
// SHOP ITEM OPERATIONS
// ============================================

/**
 * Get all shop items for a guild
 * @param {string} guildId - Guild ID
 * @param {string} category - Item category filter
 * @param {number} limit - Maximum items to return
 * @returns {Promise<Array>} Shop items, sorted by type and price
 */
export async function getShopItems(guildId, category = 'all', limit = 500) {
    let query = `
        SELECT s.*,
               COALESCE((SELECT SUM(quantity) FROM shop_inventory WHERE item_id = s.id AND guild_id = ?), 0) as total_owned
        FROM shop_items s
        WHERE (s.guild_id = ? OR s.guild_id IS NULL) AND s.is_active = TRUE
    `;
    const params = [guildId, guildId];

    if (category !== 'all') {
        query += ' AND s.item_type = ?';
        params.push(category);
    }

    query += ' ORDER BY s.item_type, s.price ASC LIMIT ?';
    params.push(limit);

    const [items] = await db.execute(query, params);
    return items;
}

/**
 * Get a specific shop item
 * @param {number} itemId - Item ID
 * @param {string} guildId - Guild ID
 * @returns {Promise<Object|null>} Shop item
 */
export async function getShopItem(itemId, guildId) {
    const [rows] = await db.execute(
        `SELECT s.*,
                COALESCE((SELECT SUM(quantity) FROM shop_inventory WHERE item_id = s.id AND guild_id = ?), 0) as total_owned
         FROM shop_items s
         WHERE s.id = ? AND (s.guild_id = ? OR s.guild_id IS NULL)`,
        [guildId, itemId, guildId]
    );

    return rows && rows.length > 0 ? rows[0] : null;
}

/**
 * Create a new shop item
 * @param {string} guildId - Guild ID
 * @param {Object} itemData - Item data
 * @returns {Promise<Object>} Created item
 */
export async function createShopItem(guildId, itemData) {
    const {
        name,
        description,
        emoji,
        type,
        price,
        sellValue = 0,
        stock = -1,
        maxPerUser = -1,
        requiredLevel = 0,
        roleId = null,
        usable = false,
        tradeable = true,
        sellable = true
    } = itemData;

    const [result] = await db.execute(
        `INSERT INTO shop_items (guild_id, item_name, item_description, item_emoji, item_type, price, sell_value, stock, max_per_user, required_level, role_id, usable, tradeable, sellable, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)`,
        [guildId, name, description, emoji, type, price, sellValue, stock, maxPerUser, requiredLevel, roleId, usable, tradeable, sellable]
    );

    return await getShopItem(result.insertId, guildId);
}

/**
 * Update a shop item
 * @param {number} itemId - Item ID
 * @param {string} guildId - Guild ID
 * @param {Object} updates - Fields to update
 * @returns {Promise<Object>} Updated item
 */
export async function updateShopItem(itemId, guildId, updates) {
    const allowedFields = ['item_name', 'item_description', 'item_emoji', 'price', 'sell_value', 'stock', 'max_per_user', 'required_level', 'role_id', 'usable', 'tradeable', 'sellable', 'is_active'];

    const updateFields = [];
    const values = [];

    for (const [key, value] of Object.entries(updates)) {
        if (allowedFields.includes(key)) {
            updateFields.push(`${key} = ?`);
            values.push(value);
        }
    }

    if (updateFields.length === 0) {
        throw new Error('No valid fields to update');
    }

    values.push(itemId, guildId);

    await db.execute(
        `UPDATE shop_items SET ${updateFields.join(', ')} WHERE id = ? AND guild_id = ?`,
        values
    );

    return await getShopItem(itemId, guildId);
}

/**
 * Delete a shop item
 * @param {number} itemId - Item ID
 * @param {string} guildId - Guild ID
 * @returns {Promise<boolean>} Success status
 */
export async function deleteShopItem(itemId, guildId) {
    await db.execute(
        'UPDATE shop_items SET is_active = FALSE WHERE id = ? AND guild_id = ?',
        [itemId, guildId]
    );

    return true;
}

// ============================================
// INVENTORY OPERATIONS
// ============================================

/**
 * Get user's inventory
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @returns {Promise<Array>} Inventory items
 */
export async function getUserInventory(guildId, userId) {
    const [items] = await db.execute(
        `SELECT ui.*, si.item_name, si.item_description, si.item_emoji, si.item_type, si.sell_value, si.usable, si.tradeable, si.sellable
         FROM shop_inventory ui
         JOIN shop_items si ON ui.item_id = si.id
         WHERE ui.guild_id = ? AND ui.user_id = ? AND ui.quantity > 0
         ORDER BY si.item_type, si.item_name`,
        [guildId, userId]
    );

    return items;
}

/**
 * Get user's quantity of a specific item
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} itemId - Item ID
 * @returns {Promise<number>} Quantity owned
 */
export async function getUserItemQuantity(guildId, userId, itemId) {
    const [rows] = await db.execute(
        'SELECT quantity FROM shop_inventory WHERE guild_id = ? AND user_id = ? AND item_id = ?',
        [guildId, userId, itemId]
    );

    return rows && rows.length > 0 ? Number(rows[0].quantity) || 0 : 0;
}

/**
 * Add item to user's inventory
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} itemId - Item ID
 * @param {number} quantity - Quantity to add
 * @returns {Promise<boolean>} Success status
 */
export async function addItemToInventory(guildId, userId, itemId, quantity = 1) {
    // UNIQUE (guild_id, user_id, item_id) makes this a single atomic upsert
    await db.execute(
        `INSERT INTO shop_inventory (guild_id, user_id, item_id, quantity) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)`,
        [guildId, userId, itemId, quantity]
    );

    return true;
}

/**
 * Remove item from user's inventory
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} itemId - Item ID
 * @param {number} quantity - Quantity to remove
 * @returns {Promise<boolean>} Success status
 */
export async function removeItemFromInventory(guildId, userId, itemId, quantity = 1) {
    // Guarded decrement: two concurrent removals can't both succeed on the same last copy
    const [result] = await db.execute(
        'UPDATE shop_inventory SET quantity = quantity - ? WHERE guild_id = ? AND user_id = ? AND item_id = ? AND quantity >= ?',
        [quantity, guildId, userId, itemId, quantity]
    );

    if (!result || result.affectedRows === 0) {
        throw new Error('Insufficient item quantity');
    }

    await db.execute(
        'DELETE FROM shop_inventory WHERE guild_id = ? AND user_id = ? AND item_id = ? AND quantity <= 0',
        [guildId, userId, itemId]
    );

    return true;
}

// ============================================
// PURCHASE & SELL OPERATIONS
// ============================================

/**
 * Purchase an item from the shop
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} itemId - Item ID
 * @param {number} quantity - Quantity to purchase
 * @param {Object} [opts] - deliver(item): what the member gets besides the item (the role). When it throws, the purchase is undone.
 * @returns {Promise<Object>} Purchase result
 */
export async function purchaseItem(guildId, userId, itemId, quantity = 1, { deliver = null } = {}) {
    const config = await getEconomyConfig(guildId);
    const item = await getShopItem(itemId, guildId);

    if (!item || !item.is_active) {
        throw new Error('Item not found or is not available for purchase');
    }

    // Check level requirement
    if (item.required_level > 0) {
        const [levelRows] = await db.execute(
            'SELECT level FROM user_levels WHERE guild_id = ? AND user_id = ?',
            [guildId, userId]
        );

        if (!levelRows || levelRows.length === 0 || levelRows[0].level < item.required_level) {
            throw new Error(`You need to be level ${item.required_level} to purchase this item`);
        }
    }

    // Check prerequisite item
    if (item.required_item_id) {
        const hasRequired = await getUserItemQuantity(guildId, userId, item.required_item_id);
        if (hasRequired === 0) {
            throw new Error('You need to own a prerequisite item to purchase this');
        }
    }

    // Check stock
    if (item.stock !== -1 && item.stock < quantity) {
        throw new Error(`Not enough stock available. Only ${item.stock} left in stock`);
    }

    // Check max per user, now and once more when the purchase is written
    const checkLimit = (owned) => {
        if (item.max_per_user !== -1 && owned + quantity > item.max_per_user) {
            throw new Error(`You can only own a maximum of ${item.max_per_user} of this item. You currently own ${owned}`);
        }
    };
    checkLimit(await getUserItemQuantity(guildId, userId, itemId));

    // Get user economy
    const userEconomy = await getOrCreateUserEconomy(guildId, userId, config);
    const totalCost = item.price * quantity;

    if (userEconomy.wallet < totalCost) {
        throw new Error(`You don't have enough ${config.currency_name}! You need ${formatMoney(totalCost, config)} but only have ${formatMoney(userEconomy.wallet, config)}`);
    }

    // Process purchase using transaction
    const connection = await db.getConnection();

    let walletBefore;

    try {
        await connection.beginTransaction();

        // Deduct the money first: the wallet stays locked, so concurrent purchases can't spend the same money twice
        ({ before: walletBefore } = await changeBalance(guildId, userId, (row) => {
            if (row.wallet < totalCost) {
                throw new Error(`You don't have enough ${config.currency_name}! You need ${formatMoney(totalCost, config)} but only have ${formatMoney(row.wallet, config)}`);
            }
            return { wallet: -totalCost, spent: totalCost };
        }, connection));
        const [[own]] = await connection.execute(
            'SELECT quantity FROM shop_inventory WHERE guild_id = ? AND user_id = ? AND item_id = ? FOR UPDATE', [guildId, userId, itemId]);
        checkLimit(Number(own?.quantity) || 0);

        // Update stock if not unlimited (guarded so the last copies can't be oversold)
        if (item.stock !== -1) {
            const [stockResult] = await connection.execute(
                'UPDATE shop_items SET stock = stock - ? WHERE id = ? AND stock >= ?',
                [quantity, itemId, quantity]
            );
            if (stockResult.affectedRows === 0) {
                throw new Error('Not enough stock available — someone just bought the last ones');
            }
        }

        // Add item to inventory (UNIQUE guild_id+user_id+item_id → atomic upsert)
        await connection.execute(
            `INSERT INTO shop_inventory (guild_id, user_id, item_id, quantity) VALUES (?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)`,
            [guildId, userId, itemId, quantity]
        );

        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }

    if (deliver) {
        try {
            await deliver(item);
        } catch (error) {
            logger.warn('[Shop] An item was paid but could not be delivered; giving the coins back', { guildId, userId, itemId, error: error.message });
            await undoPurchase(guildId, userId, item, quantity, totalCost);
            throw new Error(`${item.item_name} could not be given to you, so you have your ${formatMoney(totalCost, config)} back. Staff can check that the bot may give this role.`);
        }
    }

    // Log transaction (after commit; a logging failure must not surface after the money moved)
    await safeLogTransaction(
        guildId,
        userId,
        'shop_buy',
        -totalCost,
        walletBefore,
        walletBefore - totalCost,
        `Purchased ${quantity}x ${item.item_name}`,
        null,
        itemId
    );

    return {
        item,
        quantity,
        totalCost,
        newBalance: walletBefore - totalCost
    };
}

/** Put everything a purchase moved back where it was: coins, stock and the item. */
async function undoPurchase(guildId, userId, item, quantity, totalCost) {
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        await changeBalance(guildId, userId, { wallet: totalCost, spent: -totalCost }, connection);
        if (item.stock !== -1) await connection.execute('UPDATE shop_items SET stock = stock + ? WHERE id = ?', [quantity, item.id]);
        await connection.execute('UPDATE shop_inventory SET quantity = quantity - ? WHERE guild_id = ? AND user_id = ? AND item_id = ?', [quantity, guildId, userId, item.id]);
        await connection.execute('DELETE FROM shop_inventory WHERE guild_id = ? AND user_id = ? AND item_id = ? AND quantity <= 0', [guildId, userId, item.id]);
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        logger.error('[Shop] A purchase could not be undone: the member paid and got nothing', { guildId, userId, itemId: item.id, quantity, totalCost, error: error.message });
        throw error;
    } finally {
        connection.release();
    }
}

/**
 * Sell an item back to the shop
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} itemId - Item ID
 * @param {number} quantity - Quantity to sell
 * @param {Object} [opts] - collect(item, left): takes back what came with the item (the role) before the coins are paid, given how many
 *        copies the member keeps. It throws to refuse the sale, and returns a function that puts it back when the sale fails.
 * @returns {Promise<Object>} Sell result
 */
export async function sellItem(guildId, userId, itemId, quantity = 1, { collect = null } = {}) {
    const config = await getEconomyConfig(guildId);
    const item = await getShopItem(itemId, guildId);

    if (!item) {
        throw new Error('Item not found');
    }

    if (!item.sellable) {
        throw new Error(`${item.item_name} cannot be sold back to the shop`);
    }

    if (item.sell_value <= 0) {
        throw new Error(`${item.item_name} has no sell value`);
    }

    // Check user inventory
    const currentQuantity = await getUserItemQuantity(guildId, userId, itemId);

    if (currentQuantity < quantity) {
        throw new Error(`You don't have enough of this item to sell. You own: ${currentQuantity}`);
    }

    // Make sure the seller has a wallet row to be paid into
    await getOrCreateUserEconomy(guildId, userId, config);
    const totalValue = item.sell_value * quantity;
    const putBack = await collect?.(item, currentQuantity - quantity);

    // Process sale using transaction
    const connection = await db.getConnection();

    let walletBefore;

    try {
        await connection.beginTransaction();

        // Remove item from inventory first (guarded: a double-click can't sell the same copy twice)
        const [invResult] = await connection.execute(
            'UPDATE shop_inventory SET quantity = quantity - ? WHERE guild_id = ? AND user_id = ? AND item_id = ? AND quantity >= ?',
            [quantity, guildId, userId, itemId, quantity]
        );
        if (invResult.affectedRows === 0) {
            throw new Error('You don\'t have enough of this item to sell anymore');
        }
        await connection.execute(
            'DELETE FROM shop_inventory WHERE guild_id = ? AND user_id = ? AND item_id = ? AND quantity <= 0',
            [guildId, userId, itemId]
        );

        // Add money
        ({ before: walletBefore } = await changeBalance(guildId, userId, { wallet: totalValue, earned: totalValue }, connection));

        // Restore stock if not unlimited
        if (item.stock !== -1) {
            await connection.execute(
                'UPDATE shop_items SET stock = stock + ? WHERE id = ?',
                [quantity, itemId]
            );
        }

        await connection.commit();
    } catch (error) {
        await connection.rollback();
        await putBack?.();
        throw error;
    } finally {
        connection.release();
    }

    // Log transaction (after commit; a logging failure must not surface after the money moved)
    await safeLogTransaction(
        guildId,
        userId,
        'shop_sell',
        totalValue,
        walletBefore,
        walletBefore + totalValue,
        `Sold ${quantity}x ${item.item_name}`,
        null,
        itemId
    );

    return {
        item,
        quantity,
        totalValue,
        newBalance: walletBefore + totalValue
    };
}

/**
 * Use a consumable item
 * @param {string} guildId - Guild ID
 * @param {string} userId - User ID
 * @param {number} itemId - Item ID
 * @returns {Promise<Object>} Use result
 */
export async function useItem(guildId, userId, itemId) {
    const item = await getShopItem(itemId, guildId);

    if (!item) {
        throw new Error('Item not found');
    }

    if (!item.usable) {
        throw new Error(`${item.item_name} is not usable`);
    }

    const currentQuantity = await getUserItemQuantity(guildId, userId, itemId);

    if (currentQuantity === 0) {
        throw new Error('You don\'t own this item');
    }

    // Consumables are used up one at a time; other usable items (tools, decorations…) stay in the
    // inventory and only have the use recorded. Either way use_count/last_used track the usage.
    const consumes = item.item_type === 'consumable';
    const [result] = await db.execute(
        `UPDATE shop_inventory
         SET quantity = quantity - ?, use_count = COALESCE(use_count, 0) + 1, last_used = NOW()
         WHERE guild_id = ? AND user_id = ? AND item_id = ? AND quantity >= 1`,
        [consumes ? 1 : 0, guildId, userId, itemId]
    );

    if (!result || result.affectedRows === 0) {
        throw new Error('You don\'t own this item');
    }

    if (consumes) {
        await db.execute(
            'DELETE FROM shop_inventory WHERE guild_id = ? AND user_id = ? AND item_id = ? AND quantity <= 0',
            [guildId, userId, itemId]
        );
    }

    // Return the item for custom effects to be handled by the command
    return {
        item,
        consumed: consumes,
        remainingQuantity: await getUserItemQuantity(guildId, userId, itemId)
    };
}

// ============================================
// HELPER FUNCTIONS
// ============================================

/**
 * Get category display name
 * @param {string} type - Category type
 * @returns {string} Display name
 */
export function getCategoryName(type) {
    const categories = {
        'role': 'Roles',
        'consumable': 'Consumables',
        'collectible': 'Collectibles',
        'tool': 'Tools',
        'decoration': 'Decorations'
    };
    return categories[type] || type;
}

/**
 * Get category emoji
 * @param {string} type - Category type
 * @returns {string} Emoji
 */
export function getTypeEmoji(type) {
    const emojis = {
        'role': '👑',
        'consumable': '🍕',
        'collectible': '💎',
        'tool': '🔧',
        'decoration': '🎨'
    };
    return emojis[type] || '📦';
}

// ============================================
// EXPORTS
// ============================================

export default {
    getShopItems,
    getShopItem,
    createShopItem,
    updateShopItem,
    deleteShopItem,
    getUserInventory,
    getUserItemQuantity,
    addItemToInventory,
    removeItemFromInventory,
    purchaseItem,
    sellItem,
    useItem,
    getCategoryName,
    getTypeEmoji
};
