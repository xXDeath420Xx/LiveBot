/*
 * Registers the main bot's guildScoped commands in one server (2026-12-09, cannabis/grow opt-in).
 *
 * guildScoped commands are held back from the main bot's global payload by deploy-commands.js, because cannabis
 * content is not eligible for the App Directory. deployScopedForGuild() puts the right ones back for one server,
 * by the rule of scopedNamesToRegister (core/guild-scoped-access.js): an enabled guild_scoped_commands row, its
 * command_names list (NULL = all) for the other commands, and the dashboard Cannabis / Grow switches for theirs.
 *
 * The main bot never replaces a server's whole command list: the same list holds /jellyfin and the per-server
 * shortcuts (core/guild-shortcuts.js, which creates and deletes its own names and remembers what it registered).
 * A PUT racing one of those would silently drop it. So this reads the list, then deletes and creates or updates
 * (POST, an upsert by name) guildScoped names only, deletes first so a full list never goes over Discord's 100;
 * everything else in the list is never touched.
 *
 * Who calls it:
 *   - scripts/deploy-guild-scoped-commands.js (CLI, every opted-in server or --guild=ID, --dry-run);
 *   - the main bot process, when a server switches Cannabis or Grow on or off in the dashboard: the dashboard asks
 *     over the bot bridge (guildScopedDeployer.requestDeploy, core/bot-bridge/server.js MANAGER_METHODS;
 *     core/opt-in-features.js) and createScopedDeployer() below runs it 3 s after the last request for that server,
 *     one run per server at a time, with the main client's own REST inside the bot process. No child process: the
 *     dashboard never runs the CLI (on staging the bot process is the one held back by CF_OFFLINE_MODE and the
 *     egress guard).
 * Tested in tests/opt-in-features.test.js (fake REST and db).
 */
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Routes } from 'discord.js';
import pool from '../utils/db.js';
import logger from '../utils/logger.js';
import { forSlashDeploy } from './command-registration.js';
import { scopedNamesToRegister } from './guild-scoped-access.js';

export const DEPLOY_DEBOUNCE_MS = 3000;
export const RETRY_MS = 60_000;
const SNOWFLAKE = /^\d{17,20}$/;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let loaded = null;
/**
 * Every guildScoped command module: `scoped` is the slash JSON of those registered as slash commands, `allNames`
 * every guildScoped name, registered or not (a text-only one must still be removed where it was registered before).
 * Loaded once per process.
 * @returns {Promise<{ scoped: object[], allNames: Set<string> }>}
 */
export function loadScopedCommands({ root = ROOT, log = logger } = {}) {
    if (loaded && root === ROOT) return loaded;
    const p = (async () => {
        const scoped = [];
        const allNames = new Set();
        const commandsPath = join(root, 'commands');
        for (const folder of fs.readdirSync(commandsPath)) {
            const folderPath = join(commandsPath, folder);
            if (!fs.statSync(folderPath).isDirectory()) continue;
            for (const file of fs.readdirSync(folderPath).filter(f => f.endsWith('.js'))) {
                try {
                    const mod = await import(pathToFileURL(join(folderPath, file)).href);
                    if (mod.default?.guildScoped && mod.default?.data) {
                        allNames.add(mod.default.data.name);
                        const slash = forSlashDeploy(mod.default);
                        if (slash) scoped.push(slash.data.toJSON());
                    }
                } catch (err) {
                    log.warn?.(`[GuildScoped] load failed ${folder}/${file}: ${err.message}`);
                }
            }
        }
        for (const c of scoped) allNames.add(c.name);
        return { scoped, allNames };
    })();
    if (root === ROOT) { loaded = p; p.catch(() => { loaded = null; }); }
    return p;
}

/**
 * Servers with the Cannabis or Grow switch on: Map guildId -> Set('cannabis' | 'grow'). One server with `guildId`.
 * Throws on a database error (the caller must not deploy on an unknown state: it would remove commands).
 */
export async function loadOptInSwitches(db = pool, guildId = null) {
    const sql = "SELECT guild_id, feature_key FROM guild_feature_config WHERE feature_key IN ('cannabis', 'grow') "
        + "AND JSON_UNQUOTE(JSON_EXTRACT(config, '$.enabled')) IN ('1', 'true')"
        + (guildId ? ' AND guild_id = ?' : '');
    const [rows] = await db.execute(sql, guildId ? [String(guildId)] : []);
    const out = new Map();
    for (const r of rows || []) {
        const g = String(r.guild_id);
        if (!out.has(g)) out.set(g, new Set());
        out.get(g).add(String(r.feature_key));
    }
    return out;
}

// What a command looks like for comparison: the fields we send, with Discord's empty defaults dropped, so a
// registered command that matches ours is not sent again. A false "differs" only costs one idempotent upsert.
// The list is read with_localizations, so the localization dictionaries are comparable.
const LOCALIZED = ['name_localizations', 'description_localizations'];
const COMMAND_KEYS = ['type', 'name', 'description', 'options', 'default_member_permissions', 'nsfw',
    'contexts', 'integration_types', ...LOCALIZED];
const OPTION_KEYS = ['type', 'name', 'description', 'required', 'choices', 'options', 'channel_types',
    'min_value', 'max_value', 'min_length', 'max_length', 'autocomplete', ...LOCALIZED];
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

function sortedDict(v) {
    if (!v || typeof v !== 'object') return null;
    const keys = Object.keys(v).filter(k => v[k] != null).sort();
    return keys.length ? Object.fromEntries(keys.map(k => [k, v[k]])) : null;
}

function canon(value, keys) {
    if (Array.isArray(value)) return value.map(v => canon(v, OPTION_KEYS));
    if (!value || typeof value !== 'object') return value;
    const out = {};
    for (const k of keys) {
        let v = value[k];
        if (k === 'type' && keys === COMMAND_KEYS) v = v ?? 1;
        if (LOCALIZED.includes(k)) v = sortedDict(v);
        // Discord's defaults: installed to the server (integration_types [0]), every context ([0, 1, 2]).
        if (k === 'integration_types' && sameList([...(v || [])].sort(), [0])) continue;
        if (k === 'contexts' && sameList([...(v || [])].sort(), [0, 1, 2])) continue;
        if (v === undefined || v === null || v === false || (Array.isArray(v) && !v.length)) continue;
        if (k === 'choices') { out[k] = v.map(c => ({ name: c.name, value: c.value, ...(sortedDict(c.name_localizations) ? { name_localizations: sortedDict(c.name_localizations) } : {}) })); continue; }
        if (k === 'contexts' || k === 'integration_types') { out[k] = [...v].sort(); continue; }
        out[k] = k === 'options' ? canon(v, OPTION_KEYS) : (k === 'default_member_permissions' ? String(v) : v);
    }
    return out;
}

/** Would registering `local` change the registered `remote` command? */
export function commandDiffers(local, remote) {
    return JSON.stringify(canon(local, COMMAND_KEYS)) !== JSON.stringify(canon(remote, COMMAND_KEYS));
}

/**
 * Bring one server's guildScoped commands in line with its row and switches.
 * @param {object} o
 * @param {import('discord.js').REST} o.rest   the main bot's REST
 * @param {string} o.clientId                  the main bot's application id
 * @param {string} o.guildId
 * @param {boolean} [o.dryRun]                 plan only, write nothing
 * @param {object} [o.db]                      { execute } for the row and switches when not given
 * @param {{ scoped: object[], allNames: Set<string> }} [o.commands]  default: loadScopedCommands()
 * @param {object|null} [o.row]                the guild_scoped_commands row (undefined: read it)
 * @param {Set<string>} [o.featuresOn]         the server's opt-in switches that are on (undefined: read them)
 * @returns {Promise<{ names: string[], changed: boolean, added: string[], updated: string[], removed: string[], kept: string[] }>}
 *   names: the guildScoped slash commands the server has afterwards; kept: the other commands in its list.
 */
export async function deployScopedForGuild({ rest, clientId, guildId, dryRun = false, db = pool, commands = null, row, featuresOn } = {}) {
    if (!rest || !clientId) throw new Error('deployScopedForGuild: no REST or application id');
    if (!SNOWFLAKE.test(String(guildId || ''))) throw new Error(`deployScopedForGuild: bad guild id ${guildId}`);
    const gid = String(guildId);
    const { scoped, allNames } = commands || await loadScopedCommands();

    if (row === undefined) {
        const [rows] = await db.execute('SELECT enabled, command_names FROM guild_scoped_commands WHERE guild_id = ? LIMIT 1', [gid]);
        row = rows?.[0] || null;
    }
    if (featuresOn === undefined) featuresOn = (await loadOptInSwitches(db, gid)).get(gid) || new Set();

    const wanted = scopedNamesToRegister({ row, allScoped: allNames, featuresOn });
    const body = scoped.filter(c => wanted.has(c.name));
    const names = body.map(c => c.name);

    const existing = await rest.get(Routes.applicationGuildCommands(clientId, gid),
        { query: new URLSearchParams({ with_localizations: 'true' }) });
    const isChat = c => (c.type ?? 1) === 1;
    const ours = new Map(existing.filter(c => isChat(c) && allNames.has(c.name)).map(c => [c.name, c]));
    const kept = existing.filter(c => !(isChat(c) && allNames.has(c.name))).map(c => c.name);

    const added = [], updated = [], removed = [];
    const toPost = [];
    for (const c of body) {
        const cur = ours.get(c.name);
        if (!cur) { added.push(c.name); toPost.push(c); } else if (commandDiffers(c, cur)) { updated.push(c.name); toPost.push(c); }
    }
    const toDelete = [...ours.values()].filter(c => !names.includes(c.name));   // switched off, unlisted, or text-only now
    for (const c of toDelete) removed.push(c.name);

    if (!dryRun) {
        // Deletes first: a list near Discord's 100 per server must not be pushed over it by the additions.
        for (const c of toDelete) await rest.delete(Routes.applicationGuildCommand(clientId, gid, c.id));
        for (const c of toPost) await rest.post(Routes.applicationGuildCommands(clientId, gid), { body: c });
    }
    return { names, changed: toPost.length + toDelete.length > 0, added, updated, removed, kept };
}

/** Discord's "Missing Access": the main bot is not in that server (a custom bot serves it). */
export function isMissingAccess(err) {
    return err?.code === 50001 || err?.rawError?.code === 50001;
}

/** Missing Access (50001) or Missing Permissions (50013): trying again will not help. */
function isPermanent(err) {
    const code = err?.code ?? err?.rawError?.code;
    return code === 50001 || code === 50013;
}

/**
 * The main bot process's side of the bridge call: requestDeploy(guildId) runs deployScopedForGuild for that
 * server DEPLOY_DEBOUNCE_MS after the last request, with the main client's REST. One run per server at a time: a
 * request that fires while a run is going marks the server and it runs once more when that run ends, so the last
 * switch always wins. A failed run (other than missing access) is tried once more after RETRY_MS.
 * Never throws; returns JSON.
 */
export function createScopedDeployer({
    getClient,
    run = deployScopedForGuild,
    delayMs = DEPLOY_DEBOUNCE_MS,
    retryMs = RETRY_MS,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    log = logger,
} = {}) {
    const pending = new Map();   // guildId -> debounce timer
    const retries = new Map();   // guildId -> retry timer
    const running = new Map();   // guildId -> the run in progress
    const dirty = new Set();     // asked again while running

    function schedule(map, guildId, ms, fn) {
        if (map.has(guildId)) clearTimer(map.get(guildId));
        const t = setTimer(fn, ms);
        t?.unref?.();
        map.set(guildId, t);
    }

    async function runOnce(guildId, attempt) {
        try {
            const client = getClient?.();
            const clientId = client?.application?.id || client?.user?.id;
            if (!client?.rest || !clientId) throw new Error('the main bot is not ready');
            const r = await run({ rest: client.rest, clientId, guildId });
            if (r?.changed) log.info?.(`[GuildScoped] ${guildId}: added ${r.added.join(',') || '-'}, updated ${r.updated.join(',') || '-'}, removed ${r.removed.join(',') || '-'}`);
            else log.debug?.(`[GuildScoped] ${guildId}: commands already up to date`);
        } catch (err) {
            if (isPermanent(err)) {
                log.info?.(`[GuildScoped] ${guildId}: the main bot cannot manage commands in this server (${err.code ?? err.rawError?.code}), nothing to register`);
            } else if (attempt === 0) {
                log.warn?.(`[GuildScoped] ${guildId}: updating the per-server commands failed, trying again in ${Math.round(retryMs / 1000)} s: ${err.message}`);
                schedule(retries, guildId, retryMs, () => { retries.delete(guildId); return fire(guildId, 1); });
            } else {
                log.warn?.(`[GuildScoped] ${guildId}: updating the per-server commands failed again: ${err.message}`);
            }
        }
    }

    function fire(guildId, attempt = 0) {
        pending.delete(guildId);
        if (running.has(guildId)) { dirty.add(guildId); return running.get(guildId); }
        const p = (async () => {
            let tryNo = attempt;
            do {
                dirty.delete(guildId);
                await runOnce(guildId, tryNo);
                tryNo = 0;
            } while (dirty.has(guildId));
        })().finally(() => running.delete(guildId));
        running.set(guildId, p);
        return p;
    }

    function requestDeploy(guildId) {
        const gid = String(guildId || '');
        if (!SNOWFLAKE.test(gid)) return { ok: false, error: 'bad guild id' };
        try {
            if (retries.has(gid)) { clearTimer(retries.get(gid)); retries.delete(gid); }   // this run supersedes it
            schedule(pending, gid, delayMs, () => fire(gid));
            return { ok: true, scheduled: true };
        } catch (err) {
            return { ok: false, error: err.message };
        }
    }

    return { requestDeploy };
}
