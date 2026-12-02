import pool from './db.js';
import logger from './logger.js';

/*
 * Every gateway event the main bot receives (messages, typing, reactions, member updates, interactions) asks
 * this first, and it used to be one database query each time. The answer only changes when a server is moved
 * to or from a custom bot, so it is cached per guild for CACHE_MS (feed-latency work, 2026-11-21). A lookup
 * that fails is not cached. invalidateGuildMappingCache() drops an entry at once.
 */
const CACHE_MS = 30_000;
const MAX_ENTRIES = 50_000;
const cache = new Map(); // guildId -> { ignore, at }

/**
 * Check if a custom bot is assigned to a guild
 * Returns true if main bot should ignore this guild, false otherwise
 * @param {string} guildId - The guild ID to check
 * @returns {Promise<boolean>}
 */
export async function shouldIgnoreGuild(guildId, { db = pool, now = Date.now() } = {}) {
  if (!guildId) return false;

  const hit = cache.get(String(guildId));
  if (hit && now - hit.at < CACHE_MS) return hit.ignore;

  try {
    const [customBotMapping] = await db.execute(
      'SELECT bot_id FROM guild_bot_mapping WHERE guild_id = ?',
      [guildId]
    );

    const ignore = customBotMapping.length > 0;
    if (cache.size >= MAX_ENTRIES) cache.clear();
    cache.set(String(guildId), { ignore, at: now });
    return ignore;
  } catch (error) {
    logger.error('[Custom Bot Check] Error checking guild mapping:', error);
    // On error, don't ignore (fail open to maintain functionality)
    return false;
  }
}

/**
 * The name of the custom bot that serves a guild, or null. For the main bot's reply when its command is
 * used in a server that a custom bot serves (events/interactionCreate.js).
 */
export async function customBotNameForGuild(guildId, { db = pool } = {}) {
  if (!guildId) return null;
  try {
    const [rows] = await db.execute(
      'SELECT c.bot_name FROM guild_bot_mapping m JOIN custom_bots c ON c.bot_id = m.bot_id WHERE m.guild_id = ? LIMIT 1',
      [guildId]
    );
    return rows[0]?.bot_name || null;
  } catch {
    return null;
  }
}

/** Forget the cached answer for one guild (or all of them). */
export function invalidateGuildMappingCache(guildId = null) {
  if (guildId == null) cache.clear();
  else cache.delete(String(guildId));
}

export default { shouldIgnoreGuild, customBotNameForGuild, invalidateGuildMappingCache };
