/*
 * Cannabis and Grow are off until a server switches them on in the dashboard (2026-12-09).
 *
 * Switching one on or off is a normal feature-config save (dashboard/routes/api/features/feature-config.js); the
 * dashboard then runs optInAfterSave() so the slash commands follow the switch:
 *   - on, on the main bot: the server needs a guild_scoped_commands row for the main bot to register any per-server
 *     command, so one is added with an empty list (the switch alone decides cannabis/grow, core/guild-scoped-access.js)
 *     unless the bot owner has turned that server's row off; then the main bot process is asked to register;
 *   - in a server a custom bot serves: nothing to register, on or off (custom bots never register cannabis/grow
 *     slash commands, core/custom-bot-commands.js; members use them as messages);
 *   - off, on the main bot: the main bot process is asked to update the server's list, which removes them.
 * The save message says what happened, including when the bot could not be reached or the database failed.
 * The registration itself runs in the main bot process (core/guild-scoped-deploy.js, createScopedDeployer), asked over
 * the bot bridge as guildScopedDeployer.requestDeploy (core/bot-bridge/server.js MANAGER_METHODS). The dashboard
 * never starts a process for it. Tested in tests/opt-in-features.test.js.
 */
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { OPT_IN_FEATURES } from './feature-config-spec.js';
import { setConfig, isEnabledValue, isFeatureOn, featureState } from './feature-config.js';
import { clearScopedCache } from './guild-scoped-access.js';

export const ROW_NOTE = 'Added when a cannabis/grow feature was switched on in the dashboard';

const TEXT = {
    added: ' The slash commands are being added to this server. They appear in Discord within a minute.',
    addFailed: ' The bot could not be reached, so the slash commands were not added. Switch Enabled off and save, then on and save again in a few minutes.',
    ownerDisabled: ' The bot owner has turned off per-server commands in this server, so these commands stay unavailable.',
    removed: ' The slash commands are being removed from this server.',
    removeFailed: ' The bot could not be reached, so the slash commands still show in Discord. They do nothing while this is off.',
    customOff: ' Members can no longer use these commands in this server.',
    dbError: " Could not update this server's commands. Switch Enabled off and save, then on and save again in a few minutes.",
};
// What a member of a custom-bot server types, after the server's prefix.
const CUSTOM_EXAMPLE = { cannabis: 'puff', grow: 'grow tools tip' };
const customOn = (feature, prefix) =>
    ` Members type these as messages, for example ${prefix}${CUSTOM_EXAMPLE[feature] || feature}. Your bot has no slash commands for them.`;

async function defaultGetPrefix(guildId) {
    const { getPrefix } = await import('./prefix-command-manager.js');
    return getPrefix(guildId);
}

async function prefixFor(guildId, getPrefix) {
    try {
        const p = await getPrefix(guildId);
        return typeof p === 'string' && p.trim() ? p.trim() : '!';
    } catch {
        return '!';
    }
}

async function isCustomBotServer(guildId, db) {
    const [mapped] = await db.execute('SELECT 1 FROM guild_bot_mapping WHERE guild_id = ? LIMIT 1', [String(guildId)]);
    return !!mapped?.length;
}

/**
 * Make sure the main bot may register per-server commands in this server.
 * @returns {Promise<'custom-bot'|'exists'|'inserted'|'disabled-by-owner'>}
 */
export async function ensureScopedAvailability(guildId, db = pool) {
    const gid = String(guildId);
    if (await isCustomBotServer(gid, db)) return 'custom-bot';
    const [rows] = await db.execute('SELECT enabled FROM guild_scoped_commands WHERE guild_id = ? LIMIT 1', [gid]);
    if (rows?.length) return Number(rows[0].enabled) ? 'exists' : 'disabled-by-owner';
    await db.execute(
        'INSERT IGNORE INTO guild_scoped_commands (guild_id, enabled, command_names, note) VALUES (?, ?, ?, ?)',
        [gid, 1, '[]', ROW_NOTE]);
    return 'inserted';
}

/** The main bot process's deployer, over the bot bridge from the dashboard (in-process where the bot runs here). */
async function bridgeCall(guildId) {
    const deployer = globalThis.botManager?.getDefaultClient?.()?.guildScopedDeployer;
    if (!deployer || typeof deployer.requestDeploy !== 'function') throw new Error('the main bot is not reachable');
    const r = await deployer.requestDeploy(String(guildId));
    if (r && r.ok === false) throw new Error(r.error || 'refused');
    return r;
}

/**
 * Ask the main bot process to bring this server's per-server commands in line (it waits 3 s for more changes).
 * Never throws. @returns {Promise<boolean>} whether the request was accepted
 */
export async function requestScopedDeploy(guildId, { call = bridgeCall } = {}) {
    try {
        await call(String(guildId));
        return true;
    } catch (err) {
        logger.warn(`[OptIn] could not ask the bot to update the commands of ${guildId}: ${err.message}`);
        return false;
    }
}

/**
 * After a Cannabis or Grow save: follow the switch. Returns text for the save message ('' when it did not change).
 * Never throws: a database error or an unreachable bot is said in the text, the save itself stands.
 * @param {object} [deps] { db, call, getPrefix } for tests
 */
export async function optInAfterSave(feature, guildId, before, after, deps = {}) {
    const { db = pool, call, getPrefix = defaultGetPrefix } = deps;
    const was = isEnabledValue(before?.enabled);
    const now = isEnabledValue(after?.enabled);
    if (was === now) return '';
    let state;
    try {
        state = now ? await ensureScopedAvailability(guildId, db)
            : (await isCustomBotServer(guildId, db) ? 'custom-bot' : 'main');
    } catch (err) {
        logger.warn(`[OptIn] ${feature} ${now ? 'on' : 'off'} in ${guildId}: ${err.message}`);
        return TEXT.dbError;
    }
    clearScopedCache(guildId);
    if (state === 'custom-bot') return now ? customOn(feature, await prefixFor(guildId, getPrefix)) : TEXT.customOff;
    if (state === 'disabled-by-owner') return TEXT.ownerDisabled;
    const reached = await requestScopedDeploy(guildId, call ? { call } : {});
    if (now) return reached ? TEXT.added : TEXT.addFailed;
    return reached ? TEXT.removed : TEXT.removeFailed;
}

/** Switch an opt-in feature on from code (same effect as saving Enabled in the dashboard). */
export async function enableOptInFeature(guildId, feature, by = null) {
    if (!OPT_IN_FEATURES.has(feature)) throw new Error(`"${feature}" is not an opt-in feature`);
    await setConfig(feature, guildId, { enabled: 1 }, by);
    return optInAfterSave(feature, guildId, { enabled: 0 }, { enabled: 1 });
}

/**
 * Split rows by whether their server has the feature switched on: one lookup per distinct server per call.
 * A failed lookup counts as off. Used by the schedulers (turn timer, leaderboards, 4:20 panels, grow reminders).
 * @returns {Promise<{on: object[], off: object[]}>}
 */
export async function keepRowsWithFeatureOn(feature, rows, { key = 'guild_id', isOn = isFeatureOn } = {}) {
    const verdict = new Map();
    for (const row of rows) {
        const gid = String(row[key]);
        if (verdict.has(gid)) continue;
        try { verdict.set(gid, (await isOn(feature, gid)) === true); } catch { verdict.set(gid, false); }
    }
    const on = [];
    const off = [];
    for (const row of rows) (verdict.get(String(row[key])) ? on : off).push(row);
    return { on, off };
}

/**
 * Like keepRowsWithFeatureOn, but a server whose switch could not be read goes in `unknown`, not `off`, so a caller
 * that closes or deletes things can leave those alone until the read works. Anything but 'on' / 'off' is unknown.
 * @returns {Promise<{on: object[], off: object[], unknown: object[]}>}
 */
export async function splitRowsByFeatureState(feature, rows, { key = 'guild_id', state = featureState } = {}) {
    const verdict = new Map();
    for (const row of rows) {
        const gid = String(row[key]);
        if (verdict.has(gid)) continue;
        let v;
        try { v = await state(feature, gid); } catch { v = 'unknown'; }
        verdict.set(gid, v === 'on' || v === 'off' ? v : 'unknown');
    }
    const out = { on: [], off: [], unknown: [] };
    for (const row of rows) out[verdict.get(String(row[key]))].push(row);
    return out;
}

/** The dashboard page's banner while an opt-in feature is off, else null. */
export function offNotice(feature, config) {
    if (!OPT_IN_FEATURES.has(feature) || isEnabledValue(config?.enabled)) return null;
    return {
        kind: 'warn',
        title: 'Off — switch on to use.',
        text: 'Nothing here works in this server until you switch on Enabled and save.',
    };
}
