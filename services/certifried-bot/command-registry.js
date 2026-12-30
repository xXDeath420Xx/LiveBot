/**
 * Command Registry for CertiFriedUtility Bot
 * Dynamically loads commands from database and merges with channel-specific configs
 */

import { registerInvalidator, publishInvalidate } from '../../core/cache-bus.js';
import logger from '../../utils/logger.js';
import pool from '../../utils/db.js';

// Import built-in command handlers
import { litCommand } from './commands/lit.js';
import { sparkCommand } from './commands/spark.js';
import { fireboardCommand } from './commands/fireboard.js';
import { seshCommand, hitCommand, passCommand, dousedCommand } from './commands/sesh.js';
import { strainCommand, lineageCommand } from './commands/strain.js';
import { triviaCommand, answerCommand } from './commands/trivia.js';
import { elevatedCommand } from './commands/elevated.js';
import { tokesHelpCommand } from './commands/help.js';
import { embersCommand } from './commands/embers.js';
import { oldGameCommand } from './commands/cfx.js';
import { shoutoutCommand } from './commands/shoutout.js';
import { sourceCommand } from './commands/source.js';
import { defaultHandlers } from './commands/defaults.js';
import { DEFAULT_KEYS } from '../../core/stream-bot/channel-basics/defaults.js';
import { parseOptions } from './command-options.js';
import { isGameSwitchedOff } from './game-switches.js';
import { builtinOn, savedFlag } from './command-state.js';
import { rewardSettings, rewardCommandFrom } from '../../core/stream-bot/channel-basics/reward-commands.js';
import { loadRewardCommands as loadRewardCommandsFromDb, rewardCommandHandler } from './reward-commands.js';

// Map command keys to their handler functions
const commandHandlers = {
    'so': shoutoutCommand,
    'source': sourceCommand, // AGPL-3.0 section 13 source offer (row: migrations/460_channel_bot_source_command.js)
    'lit': litCommand,
    'spark': sparkCommand,
    'fireboard': fireboardCommand,
    'embers': embersCommand,
    'sesh': seshCommand,
    'hit': hitCommand,
    'pass': passCommand,
    'doused': dousedCommand,
    'strain': strainCommand,
    'lineage': lineageCommand,
    'trivia': triviaCommand,
    'answer': answerCommand,
    'elevated': elevatedCommand,
    'tokes': tokesHelpCommand,
    // The closed game's commands say where it went
    'cfx': oldGameCommand,
    'cfxdaily': oldGameCommand,
    'cfxmarket': oldGameCommand,
    'cfxleaderboard': oldGameCommand,
    'cfxsell': oldGameCommand,
    // Wave A ready-made commands (core/stream-bot/channel-basics/defaults.js, rows from migration 503). Unlike the older built-ins
    // they are OFF in a channel until its tokes_channel_commands row switches them on (DEFAULT_KEYS below).
    ...defaultHandlers
};

export { builtinOn };   // command-state.js: on or off without and with a row of the channel

// Cache for global command configs (TTL: 5 minutes)
let globalCommandCache = null;
let globalCacheTime = 0;
const GLOBAL_CACHE_TTL = 5 * 60 * 1000;

// Cache for channel-specific configs (Map<channelId, {config, time}>)
const channelCommandCache = new Map();
const CHANNEL_CACHE_TTL = 2 * 60 * 1000;

// Cache for custom commands (Map<channelId, {commands, time}>)
const customCommandCache = new Map();
const CUSTOM_CACHE_TTL = 2 * 60 * 1000;

// Reward commands (core/stream-bot/channel-basics/reward-commands.js), Map<channelId, {value, time}>, same TTL as the channel cache.
const rewardCommandCache = new Map();

/**
 * The channel's reward commands ({ list, byName }) or null: only while features_enabled.reward_commands.on, only Twitch.
 * `loader(channelRow)` is for tests; the bot reads the tokes_channels row and the lists through the shared pool.
 */
export async function loadRewardCommands(channelId, feats, { loader = null, now = Date.now() } = {}) {
    if (!rewardSettings(feats).on) return null;
    const cached = rewardCommandCache.get(channelId);
    if (cached && (now - cached.time) < CHANNEL_CACHE_TTL) return cached.value;
    let value = null;
    try {
        if (loader) value = await loader(channelId);
        else {
            const [[row]] = await pool.execute('SELECT id, platform, channel_id FROM tokes_channels WHERE id = ?', [channelId]);
            value = row && row.platform === 'twitch' ? await loadRewardCommandsFromDb(pool, row, feats) : null;
        }
    } catch (error) {
        logger.error('[CommandRegistry] Failed to load reward commands', { error: error.message, channelId });
        return null;   // not cached: the next line tries again
    }
    rewardCommandCache.set(channelId, { value, time: now });
    return value;
}

/**
 * Load global command configurations from database
 */
async function loadGlobalCommands() {
    const now = Date.now();

    // Return cached if valid
    if (globalCommandCache && (now - globalCacheTime) < GLOBAL_CACHE_TTL) {
        return globalCommandCache;
    }

    try {
        const [rows] = await pool.execute(
            `SELECT * FROM tokes_global_command_config WHERE is_enabled = 1`
        );

        // Build command map: key -> config
        const commandMap = new Map();
        for (const row of rows) {
            commandMap.set(row.command_key, {
                key: row.command_key,
                handler: commandHandlers[row.command_key],
                aliases: JSON.parse(row.default_aliases || '[]'),
                response: row.default_response,
                cooldown: row.cooldown_default ?? 5,
                modOnly: row.mod_only === 1,
                broadcasterOnly: row.broadcaster_only === 1,
                category: row.category,
                description: row.description
            });
        }

        globalCommandCache = commandMap;
        globalCacheTime = now;

        logger.debug('[CommandRegistry] Loaded global commands', { count: commandMap.size });
        return commandMap;

    } catch (error) {
        logger.error('[CommandRegistry] Failed to load global commands', { error: error.message });
        return new Map();
    }
}

/**
 * Load channel-specific command configurations
 */
async function loadChannelCommands(channelId) {
    const now = Date.now();
    const cached = channelCommandCache.get(channelId);

    // Return cached if valid
    if (cached && (now - cached.time) < CHANNEL_CACHE_TTL) {
        return cached.config;
    }

    try {
        const [rows] = await pool.execute(
            `SELECT * FROM tokes_channel_commands WHERE channel_id = ?`,
            [channelId]
        );

        // Build override map: command_key -> config
        const overrideMap = new Map();
        for (const row of rows) {
            overrideMap.set(row.command_key, {
                enabled: row.is_enabled === 1,
                aliases: row.custom_aliases ? JSON.parse(row.custom_aliases) : null,
                response: row.custom_response,
                cooldown: row.cooldown_override,
                // null: the channel never chose, so the command's own limit applies (command-state.js)
                modOnly: savedFlag(row.mod_only),
                broadcasterOnly: savedFlag(row.broadcaster_only),
                // Wave A (migration 503): a renamed built-in answers to this name instead of its key.
                name: row.custom_name ? String(row.custom_name).toLowerCase() : null,
                // Wave H (#45, migration 511): reply style, live/offline only, end date, crowd threshold.
                options: row.cmd_options ? parseOptions(row.cmd_options) : null
            });
        }

        channelCommandCache.set(channelId, { config: overrideMap, time: now });
        return overrideMap;

    } catch (error) {
        logger.error('[CommandRegistry] Failed to load channel commands', { error: error.message, channelId });
        return new Map();
    }
}

/**
 * Load custom commands for a channel
 */
async function loadCustomCommands(channelId) {
    const now = Date.now();
    const cached = customCommandCache.get(channelId);

    // Return cached if valid
    if (cached && (now - cached.time) < CUSTOM_CACHE_TTL) {
        return cached.commands;
    }

    try {
        const [rows] = await pool.execute(
            `SELECT * FROM tokes_custom_commands WHERE channel_id = ? AND is_enabled = 1`,
            [channelId]
        );

        // Build custom command map: name -> config
        const customMap = new Map();
        for (const row of rows) {
            customMap.set(row.command_name.toLowerCase(), {
                id: row.id,
                name: row.command_name,
                response: row.response,
                cooldown: row.cooldown ?? 5,
                modOnly: row.mod_only === 1,
                broadcasterOnly: row.broadcaster_only === 1,
                useCount: row.use_count,
                options: row.cmd_options ? parseOptions(row.cmd_options) : null
            });
        }

        customCommandCache.set(channelId, { commands: customMap, time: now });
        return customMap;

    } catch (error) {
        logger.error('[CommandRegistry] Failed to load custom commands', { error: error.message, channelId });
        return new Map();
    }
}

/**
 * Resolve a typed command name to a built-in command: renamed built-ins first, then key / alias, then the channel's own
 * aliases. A command of a smoke game the channel has not switched on (game-switches.js) never matches, so its names
 * (e.g. !commands, which the Tokes help also answers to) fall through to the ready-made command that shares them.
 * @returns {{ key: string, config: object }|null}
 */
export function resolveBuiltin({ globalCommands, channelOverrides, cmdLower, feats }) {
    const hit = (key, config) => ({ key, config });

    // A renamed built-in (wave A custom_name) answers to its new name and the channel's aliases, no longer to its key.
    for (const [key, config] of globalCommands) {
        if (isGameSwitchedOff(feats, key)) continue;
        const override = channelOverrides.get(key);
        if (override?.name && override.name === cmdLower) return hit(key, config);
    }

    for (const [key, config] of globalCommands) {
        if (isGameSwitchedOff(feats, key)) continue;
        if (channelOverrides.get(key)?.name) continue;   // renamed: the old name and default aliases are free
        if (key === cmdLower) return hit(key, config);
        // Check aliases (a wave A ready-made command with its own alias list uses only that list)
        const own = DEFAULT_KEYS.has(key) ? channelOverrides.get(key)?.aliases : null;
        const aliases = own || config.aliases || [];
        if (aliases.includes(cmdLower)) return hit(key, config);
    }

    // Also check channel-specific aliases
    for (const [key, config] of globalCommands) {
        if (isGameSwitchedOff(feats, key)) continue;
        const override = channelOverrides.get(key);
        if (override && override.aliases && override.aliases.includes(cmdLower)) return hit(key, config);
    }
    return null;
}

/** The channel's parsed features_enabled ({} when unreadable), for callers that did not pass it in. */
async function loadChannelFeats(channelId) {
    try {
        const [[row]] = await pool.execute('SELECT features_enabled FROM tokes_channels WHERE id = ?', [channelId]);
        const raw = row?.features_enabled;
        const feats = raw ? (typeof raw === 'string' ? JSON.parse(raw) : raw) : {};
        return feats && typeof feats === 'object' ? feats : {};
    } catch (error) {
        logger.error('[CommandRegistry] Failed to load channel switches', { error: error.message, channelId });
        return {};   // unreadable counts as off
    }
}

/**
 * Get merged command configuration for a channel
 * Returns: { handler, response, cooldown, modOnly, broadcasterOnly, isCustom }
 */
export async function getCommand(channelId, commandName, { feats: given } = {}) {
    const cmdLower = commandName.toLowerCase();
    const feats = given !== undefined ? given : await loadChannelFeats(channelId);

    // Load all configurations
    const globalCommands = await loadGlobalCommands();
    const channelOverrides = await loadChannelCommands(channelId);
    const customCommands = await loadCustomCommands(channelId);

    // Priority 1: Check custom commands
    if (customCommands.has(cmdLower)) {
        const custom = customCommands.get(cmdLower);
        return {
            key: custom.name,
            handler: null, // Custom commands use response template
            response: custom.response,
            cooldown: custom.cooldown,
            modOnly: custom.modOnly,
            broadcasterOnly: custom.broadcasterOnly,
            isCustom: true,
            customId: custom.id,
            options: custom.options || null
        };
    }

    // Priority 2: Find built-in command (by key or alias); commands of a smoke game the channel has not switched on are skipped
    const found = resolveBuiltin({ globalCommands, channelOverrides, cmdLower, feats });
    const foundKey = found?.key ?? null;
    const foundConfig = found?.config ?? null;

    if (!foundKey || !foundConfig) {
        // Priority 3: a reward command (Twitch, switch on). Regular commands always win: their names are never reward commands.
        return rewardCommandFrom(await loadRewardCommands(channelId, feats), cmdLower, rewardCommandHandler);
    }

    // Check if globally disabled
    if (!foundConfig.handler) {
        return null;
    }

    // Check channel override
    const override = channelOverrides.get(foundKey);
    if (!builtinOn(foundKey, override)) {
        return null; // Disabled for this channel (wave A ready-made commands: not switched on yet)
    }

    // Merge configs
    return {
        key: foundKey,
        handler: foundConfig.handler,
        response: override?.response || foundConfig.response,
        cooldown: override?.cooldown ?? foundConfig.cooldown,
        modOnly: override?.modOnly ?? foundConfig.modOnly,
        broadcasterOnly: override?.broadcasterOnly ?? foundConfig.broadcasterOnly,
        isCustom: false,
        options: override?.options || null
    };
}

/**
 * Get all available commands for a channel (for help display)
 */
export async function getAvailableCommands(channelId, { feats: given } = {}) {
    const feats = given !== undefined ? given : await loadChannelFeats(channelId);
    const globalCommands = await loadGlobalCommands();
    const channelOverrides = await loadChannelCommands(channelId);
    const customCommands = await loadCustomCommands(channelId);

    const available = [];

    // Add built-in commands
    for (const [key, config] of globalCommands) {
        const override = channelOverrides.get(key);

        // Skip if disabled for this channel (and wave A ready-made commands not switched on) or a smoke game that is off
        if (!builtinOn(key, override) || isGameSwitchedOff(feats, key)) {
            continue;
        }

        available.push({
            key: override?.name || key,
            commandKey: key,
            aliases: override?.aliases || config.aliases,
            description: config.description,
            cooldown: override?.cooldown ?? config.cooldown,
            modOnly: override?.modOnly ?? config.modOnly,
            broadcasterOnly: override?.broadcasterOnly ?? config.broadcasterOnly,
            category: config.category,
            isCustom: false
        });
    }

    // Add custom commands
    for (const [name, config] of customCommands) {
        available.push({
            key: name,
            aliases: [],
            description: `Custom command`,
            cooldown: config.cooldown,
            modOnly: config.modOnly,
            broadcasterOnly: config.broadcasterOnly,
            category: 'custom',
            isCustom: true
        });
    }

    // Reward commands (only while the channel's switch is on)
    const rewards = await loadRewardCommands(channelId, feats);
    for (const [name, e] of rewards?.byName || []) {
        available.push({ key: name, aliases: [], description: `Channel point reward: ${e.title}`, cooldown: 10, modOnly: false, category: 'rewards', isCustom: false, isReward: true });
    }

    return available;
}

/**
 * Increment custom command use count
 */
export async function incrementCustomCommandUse(customId) {
    try {
        await pool.execute(
            `UPDATE tokes_custom_commands SET use_count = use_count + 1 WHERE id = ?`,
            [customId]
        );
    } catch (error) {
        logger.error('[CommandRegistry] Failed to increment custom command use', { error: error.message });
    }
}

/**
 * Invalidate cache for a channel
 */
function invalidateChannelCacheInProcess(channelId) {
    channelCommandCache.delete(channelId);
    customCommandCache.delete(channelId);
    rewardCommandCache.delete(channelId);
    logger.debug('[CommandRegistry] Invalidated cache for channel', { channelId });
}

/**
 * Invalidate global command cache
 */
function invalidateGlobalCacheInProcess() {
    globalCommandCache = null;
    globalCacheTime = 0;
    logger.debug('[CommandRegistry] Invalidated global command cache');
}

export { commandHandlers };

// Every process drops its copy when any process invalidates (cache bus (reliability phase 2), core/cache-bus.js).
export function invalidateChannelCache(...args) { const r = invalidateChannelCacheInProcess(...args); publishInvalidate('services/certifried-bot/command-registry.js#invalidateChannelCache', args); return r; }
registerInvalidator('services/certifried-bot/command-registry.js#invalidateChannelCache', invalidateChannelCacheInProcess);
export function invalidateGlobalCache(...args) { const r = invalidateGlobalCacheInProcess(...args); publishInvalidate('services/certifried-bot/command-registry.js#invalidateGlobalCache', args); return r; }
registerInvalidator('services/certifried-bot/command-registry.js#invalidateGlobalCache', invalidateGlobalCacheInProcess);
