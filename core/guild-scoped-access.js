/*
 * Where a per-server (guildScoped) command is available: the same rule its registration follows.
 *
 * guildScoped commands (/ban, /modreason, /weekly-recap, /grow, /cannabis and the smoke-circle commands)
 * are kept out of the main bot's global command set, which is what the Discord App Directory reviews
 * (core/bot-manager.js, deploy-commands.js). They are registered only:
 *   - by the main bot, in servers with an enabled guild_scoped_commands row, limited to that row's
 *     command_names when it has a list (core/guild-scoped-deploy.js, migration 436);
 *   - by a custom bot, in the servers it serves (client.assignedGuilds, from guild_bot_mapping).
 *
 * Cannabis and grow commands (optInFeatureOf, core/feature-config-spec.js) are opt-in: they are available only
 * while the server's Cannabis / Grow switch is on in the dashboard, on a custom bot too. For the main bot they
 * still need an enabled row, but the row's command_names list is ignored for them: the switch decides. A NULL
 * list therefore means "every guildScoped command except cannabis/grow". A failed switch read counts as off.
 *
 * The chat bridge (core/universal-commands.js) and the legacy prefix commands (core/prefix-command-manager.js)
 * check this before running one, so `!puff` or `/cannabis` typed as a message does nothing where the
 * command is not registered (H-711). The dashboard asks the same question for the Ban requests section (H-712).
 *
 * A database error fails closed: the command stays unavailable (or keeps the last answer for that server).
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { optInFeatureOf } from './feature-config-spec.js';
import { registerInvalidator, publishInvalidate } from './cache-bus.js';

const TTL_MS = 60_000;
const cache = new Map();   // guildId -> { at, names: null | 'all' | Set<string> }
let db = pool;

const defaultFeatureReader = (feature, guildId) =>
    import('./feature-config.js').then(m => m.isFeatureOn(feature, guildId));
let featureReader = defaultFeatureReader;

/** Tests: use another database handle ({ execute }) and start with an empty cache. */
export function _setDb(next) { db = next || pool; cache.clear(); }

/** Tests: read the Cannabis / Grow switch with `fn(feature, guildId) -> Promise<boolean>` (null: the real one). */
export function _setFeatureReader(fn) { featureReader = fn || defaultFeatureReader; }

/** Is opt-in `feature` switched on in this server? Any error counts as off. */
async function switchOn(feature, guildId) {
    try {
        return (await featureReader(feature, String(guildId))) === true;
    } catch (err) {
        logger.warn(`[GuildScoped] ${feature} switch lookup failed for ${guildId}: ${err.message}`);
        return false;
    }
}

function clearScopedCacheInProcess(guildId = null) {
    if (guildId == null) cache.clear();
    else cache.delete(String(guildId));
}

/** Forget the cached opt-in for one server (or all of them), in every process (core/cache-bus.js). */
export function clearScopedCache(guildId = null) {
    const r = clearScopedCacheInProcess(guildId);
    publishInvalidate('core/guild-scoped-access.js#clearScopedCache', [guildId == null ? null : String(guildId)]);
    return r;
}
registerInvalidator('core/guild-scoped-access.js#clearScopedCache', clearScopedCacheInProcess);

/**
 * A guild_scoped_commands row as the deploy script reads it.
 * @returns {null | 'all' | Set<string>} null: not opted in; 'all': every guildScoped command; else the listed names
 */
export function namesFromRow(row) {
    if (!row || !Number(row.enabled)) return null;
    if (row.command_names == null || row.command_names === '') return 'all';
    try {
        const list = JSON.parse(row.command_names);
        return Array.isArray(list) ? new Set(list.map(String)) : 'all';
    } catch {
        return 'all';   // the deploy script registers every guildScoped command when the list cannot be read
    }
}

/**
 * The guildScoped command names the main bot registers in a server (core/guild-scoped-deploy.js).
 * No enabled row: none. Cannabis/grow names: only with their switch on, whatever the row's list says.
 * Other names: every one for a NULL list, else the listed ones.
 * @param {{ row: object|null, allScoped: Iterable<string>, featuresOn: Set<string> }} o
 * @returns {Set<string>}
 */
export function scopedNamesToRegister({ row, allScoped, featuresOn }) {
    const names = namesFromRow(row);
    const out = new Set();
    if (names === null) return out;
    for (const raw of allScoped || []) {
        const n = String(raw);
        const feature = optInFeatureOf(n);
        if (feature ? featuresOn?.has(feature) : (names === 'all' || names.has(n))) out.add(n);
    }
    return out;
}

async function optedIn(guildId) {
    const key = String(guildId);
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.names;
    try {
        const [rows] = await db.execute(
            'SELECT enabled, command_names FROM guild_scoped_commands WHERE guild_id = ? LIMIT 1', [key]);
        const names = namesFromRow(rows?.[0]);
        cache.set(key, { at: Date.now(), names });
        if (cache.size > 5000) cache.delete(cache.keys().next().value);
        return names;
    } catch (err) {
        logger.warn(`[GuildScoped] opt-in lookup failed for ${key}: ${err.message}`);
        return hit ? hit.names : null;
    }
}

/** Would the main bot register guildScoped command `name` in this server? (the rule of scopedNamesToRegister) */
export async function isOptedIn(guildId, name) {
    if (!guildId || !name) return false;
    const names = await optedIn(guildId);
    if (names === null) return false;
    const feature = optInFeatureOf(String(name));
    if (feature) return switchOn(feature, guildId);
    return names === 'all' || (names instanceof Set && names.has(String(name)));
}

/** Cannabis/grow command: is its switch on here? Any other command: true. */
async function optInAllows(guildId, name) {
    const feature = optInFeatureOf(String(name || ''));
    return feature ? switchOn(feature, guildId) : true;
}

/**
 * Chat path: may `client` run guildScoped command `name` in `guildId`?
 * A custom bot registers its guildScoped commands in every server it serves; the main bot only in opted-in ones.
 * Either way a cannabis/grow command also needs its dashboard switch on.
 */
export async function isScopedCommandAvailable(client, guildId, name) {
    if (!guildId) return false;
    if (client && client.isDefaultBot === false) {
        const assigned = client.assignedGuilds;
        if (Array.isArray(assigned) && !assigned.map(String).includes(String(guildId))) return false;
        return optInAllows(guildId, name);
    }
    return isOptedIn(guildId, name);
}

/**
 * Dashboard: is guildScoped command `name` registered in this server, by a custom bot that serves it
 * (a guild_bot_mapping row, the same test utils/custom-bot-check.js uses) or by the main bot's opt-in?
 * Cannabis/grow commands also need their switch on.
 */
export async function isCommandAvailableInGuild(guildId, name) {
    if (!guildId) return false;
    try {
        const [rows] = await db.execute('SELECT 1 FROM guild_bot_mapping WHERE guild_id = ? LIMIT 1', [String(guildId)]);
        if (rows?.length) return optInAllows(guildId, name);
    } catch (err) {
        logger.warn(`[GuildScoped] custom bot lookup failed for ${guildId}: ${err.message}`);
    }
    return isOptedIn(guildId, name);
}

/**
 * The guildScoped command a legacy prefix command (core/prefix-command-registry.js) stands in for:
 * the 'cannabis' category runs the /cannabis toke handlers or the /grow handlers.
 * @returns {string|null}
 */
export function legacyScopedCommand(def) {
    if (!def || def.category !== 'cannabis') return null;
    return /\/grow-[^/]*\.js$/.test(String(def.handler?.file || '')) ? 'grow' : 'cannabis';
}
