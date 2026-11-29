/*
 * Re-run the permission-drift check for one server soon after its settings change (2026-11-23).
 *
 * core/perm-drift.js checks every server once a day, so a fixed problem (a default announcement channel set, a deleted
 * channel replaced) stayed on the overview banner for up to 24 hours. Now:
 *   - every successful dashboard save under /manage/:guildId or /api/guilds/:guildId (dashboard/server.js, the same
 *     middleware that clears the config cache) and every admin interaction in Discord (events/interactionCreate.js)
 *     calls scheduleRecheck(guildId): one check a few seconds after the LAST change, never more than one per
 *     MIN_GAP_MS per server;
 *   - the banner's "Re-check now" button (POST /manage/:guildId/perm-drift/recheck) runs one at once, at most once per
 *     BUTTON_COOLDOWN_MS per server.
 * These checks always run with notify: false: they update the stored state (and so the banner) and never post in the
 * server or DM anyone. Only the daily run announces newly broken permissions.
 *
 * Which process runs it: the check needs the gateway cache of the bot that serves the server. In a process that holds
 * that session it runs here; anywhere else (the cf-dashboard app, the bot process for a bot that lives in a worker) it
 * goes over the bot bridge as the 'permDrift.check' RPC (core/bot-bridge/server.js) to the process that owns the
 * server's bot: the mapped custom bot for multi-bot servers, else the default bot.
 * Tested in tests/perm-drift-recheck.test.js.
 */
import logger from '../utils/logger.js';

export const DEBOUNCE_MS = 5_000;
export const INTERACTION_DEBOUNCE_MS = 10_000;
export const MIN_GAP_MS = 15_000;
export const BUTTON_COOLDOWN_MS = 30_000;
const SNOWFLAKE = /^\d{17,20}$/;

/** The bot key the bridge knows a client by ('default' for the main bot). */
function keyOf(client) {
    if (!client) return null;
    return client.isDefaultBot ? 'default' : (client.botId || null);
}

/**
 * Check one server now, wherever its bot runs. Never posts or DMs (notify: false).
 * @returns {Promise<{ ok: boolean, state?: object|null, via?: string, error?: string }>}
 */
export async function recheckGuild(guildId, { botManager = globalThis.botManager, check = null } = {}) {
    if (!SNOWFLAKE.test(String(guildId || ''))) return { ok: false, error: 'bad guild id' };
    const bm = botManager;
    if (!bm) return { ok: false, error: 'no bot manager in this process' };

    // This process holds the gateway session of the server's bot: check here.
    const local = typeof bm.getLocalClientForGuild === 'function' ? bm.getLocalClientForGuild(guildId) : null;
    const guild = local?.guilds?.cache?.get(guildId);
    if (guild?.members?.me) {
        const run = check || (await import('./perm-drift.js')).checkGuild;
        const state = await run(guild, { notify: false });
        return { ok: !!state, state: state || null, via: 'local' };
    }

    // Another process owns it: ask that process over the bot bridge.
    if (typeof bm.remoteRpc === 'function') {
        const client = typeof bm.getClientForGuild === 'function' ? bm.getClientForGuild(guildId) : null;
        const key = keyOf(client) || bm.guildBotMapping?.get?.(guildId) || 'default';
        const r = await bm.remoteRpc('permDrift.check', [{ guildId, botId: key === 'default' ? null : key }], key);
        return { ok: r?.ok !== false && !!r?.state, state: r?.state || null, via: 'bridge', ...(r?.error ? { error: r.error } : {}) };
    }
    return { ok: false, error: 'no bot serves this server from here' };
}

/**
 * A per-server debouncer: schedule() collapses a burst of saves into one check DEBOUNCE_MS after the last one,
 * and keeps at least MIN_GAP_MS between two checks of the same server.
 */
export function createRechecker({
    run = (guildId) => recheckGuild(guildId),
    delayMs = DEBOUNCE_MS,
    minGapMs = MIN_GAP_MS,
    now = Date.now,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    log = logger,
} = {}) {
    const pending = new Map();   // guildId -> timer
    const lastRun = new Map();   // guildId -> time of the last check started

    async function fire(guildId, reason) {
        pending.delete(guildId);
        lastRun.set(guildId, now());
        try {
            const r = await run(guildId);
            if (r && r.ok === false) log.debug?.(`[PermDrift] re-check of ${guildId} (${reason}) did not run: ${r.error || 'unknown'}`);
            else log.debug?.(`[PermDrift] re-checked ${guildId} after ${reason}: ${r?.state?.problems?.length ?? '?'} problem(s)`);
        } catch (err) {
            log.debug?.(`[PermDrift] re-check of ${guildId} (${reason}) failed: ${err.message}`);
        }
    }

    function schedule(guildId, { reason = 'settings change', delay = delayMs } = {}) {
        const id = String(guildId || '');
        if (!SNOWFLAKE.test(id)) return false;
        const prev = pending.get(id);
        if (prev) clearTimer(prev);
        const since = now() - (lastRun.get(id) ?? -Infinity);
        const wait = Math.max(delay, minGapMs - since);
        const t = setTimer(() => { fire(id, reason); }, wait);
        t?.unref?.();
        pending.set(id, t);
        if (lastRun.size > 5000) for (const [g, at] of lastRun) if (now() - at > minGapMs) lastRun.delete(g);
        return true;
    }

    /** Run at once (the button); drops a pending debounced check for the same server. */
    async function runNow(guildId) {
        const id = String(guildId || '');
        const prev = pending.get(id);
        if (prev) { clearTimer(prev); pending.delete(id); }
        lastRun.set(id, now());
        return run(id);
    }

    return { schedule, runNow, pending, lastRun };
}

/** Per-server cooldown for the "Re-check now" button. take() answers { ok } or { ok: false, retryAfterMs }. */
export function createCooldown(ms = BUTTON_COOLDOWN_MS, now = Date.now) {
    const last = new Map();
    return {
        take(key) {
            const t = now();
            const prev = last.get(key);
            if (prev !== undefined && t - prev < ms) return { ok: false, retryAfterMs: ms - (t - prev) };
            last.set(key, t);
            if (last.size > 5000) for (const [k, at] of last) if (t - at >= ms) last.delete(k);
            return { ok: true };
        },
    };
}

const shared = createRechecker();

/** Debounced re-check after a settings change (dashboard saves, admin interactions). Never posts or DMs. */
export function scheduleRecheck(guildId, opts) {
    return shared.schedule(guildId, opts);
}

/** Immediate re-check (the banner button). Never posts or DMs. */
export function recheckNow(guildId) {
    return shared.runNow(guildId);
}

// Interactions that change what collectNeeds() reads come from people who manage the server, from the admin and
// streams command categories (they may be opened to other roles on the Commands page), or from the stream sign-up
// and approval flows, which add subscriptions.
const ADMIN_CATEGORIES = new Set(['admin', 'streams']);
const SUBSCRIPTION_FLOWS = /^(stream_signup|announcement_approval)/;
const MANAGE_GUILD = 1n << 5n;

/** events/interactionCreate.js: schedule a re-check when this interaction may have changed the server's settings. */
export function noteSettingsInteraction(interaction, schedule = scheduleRecheck) {
    try {
        const guildId = interaction?.guildId;
        if (!guildId || interaction.isAutocomplete?.()) return false;
        const perms = interaction.memberPermissions;
        const manages = !!perms?.has?.(MANAGE_GUILD);
        const category = interaction.isChatInputCommand?.() ? interaction.client?.commands?.get?.(interaction.commandName)?.category : null;
        const flow = typeof interaction.customId === 'string' && SUBSCRIPTION_FLOWS.test(interaction.customId);
        if (!manages && !ADMIN_CATEGORIES.has(category) && !flow) return false;
        return schedule(guildId, { reason: 'an admin interaction', delay: INTERACTION_DEBOUNCE_MS });
    } catch {
        return false;
    }
}

export default { recheckGuild, createRechecker, createCooldown, scheduleRecheck, recheckNow, noteSettingsInteraction };
