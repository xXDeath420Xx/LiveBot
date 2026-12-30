/*
 * Shared reward plumbing for emoji hunts, community goals, loyalty redemptions and tournaments.
 *
 *   coins → the live economy wallet (user_economy) + an economy_transactions 'reward' row, the
 *           same path daily challenges and achievements pay through.
 *   XP    → the owning bot's leveling manager (user_levels, level maths included).
 */
import logger from '../utils/logger.js';
import { getEconomyConfig, addCurrency } from './economy-manager.js';

/** The bot client that serves `guildId` (custom bots own some guilds), else `fallback`. */
export function clientFor(guildId, fallback = null) {
    const bm = global.botManager;
    return bm?.getClientForGuild?.(guildId) || fallback || bm?.getDefaultClient?.() || null;
}

/**
 * True when `client` is the bot that should act for `guildId`. Guilds served by a custom bot may
 * also contain the main bot; both receive the same gateway events, so only one may react.
 */
export function isOwningClient(client, guildId) {
    const owner = global.botManager?.getClientForGuild?.(guildId);
    return !owner || owner === client;
}

/**
 * Credit coins to a member's wallet. Throws if the wallet update itself fails (callers decide
 * whether to retry/refund); a failed ledger insert after the credit is only logged.
 */
export async function payCoins(guildId, userId, amount, description) {
    const n = Math.floor(Number(amount));
    if (!(n > 0)) return 0;
    await addCurrency(guildId, userId, n, String(description).slice(0, 500));
    return n;
}

/** Add XP through the owning bot's leveling manager. Returns false (and logs) if it is unavailable. */
export async function giveXP(guildId, userId, amount, context = '') {
    const n = Math.floor(Number(amount));
    if (!(n > 0)) return false;
    const bm = global.botManager;
    const lm = bm?.getClientForGuild?.(guildId)?.levelingManager || bm?.getDefaultClient?.()?.levelingManager || null;
    if (!lm) {
        logger.error('[BGamesRewards] Leveling manager unavailable — XP not paid', { guildId, userId, amount: n, context });
        return false;
    }
    await lm.addXP(guildId, userId, n);
    return true;
}

/** "🪙 500 coins" in the guild's own currency. */
export async function formatCoins(guildId, amount) {
    try {
        const cfg = await getEconomyConfig(guildId);
        return `${cfg.currency_emoji || '💰'} ${Number(amount).toLocaleString()} ${cfg.currency_name || 'coins'}`;
    } catch (err) {
        logger.warn('[BGamesRewards] Could not read economy config for currency label', { guildId, error: err.message });
        return `${Number(amount).toLocaleString()} coins`;
    }
}
