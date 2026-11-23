/*
 * Per-bot restarts with backoff for the custom bots (2026-11-21, reliability item 2).
 *
 * discord.js reconnects a dropped gateway session by itself. What it does not recover from:
 *   - a login that failed at startup (Discord 5xx, a DNS blip, a timeout): the bot stayed offline until the
 *     next process restart;
 *   - an invalidated session: discord.js gives up and the client stays dead;
 *   - a client that never gets back to READY (stuck reconnect loop).
 * The supervisor probes every watched custom bot every PROBE_MS; one that has not been ready for STUCK_MS, or was
 * invalidated, or failed to start for a reason that may pass, is logged in again on its own, without touching the
 * main bot or the other custom bots. Retries back off exponentially (30 s, 1, 2, 4 ... capped at 30 min, with
 * jitter), so a bot that cannot connect costs at most a couple of identify calls an hour. Failures that will not
 * pass on their own (invalid token 4004, disallowed intents 4014, no guilds) are not retried; they stay on the
 * bot's error line in /bot-management until someone fixes them.
 *
 * Off unless CF_BOT_SUPERVISOR=1 (first step, feature-flagged). The health probe summary is in /api/health
 * (gateway.supervisor) either way.
 *
 * Tested in tests/bot-supervisor.test.js.
 */
export const PROBE_MS = 60_000;
export const STUCK_MS = 5 * 60_000;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 30 * 60_000;

/** Delay before retry number `attempt` (1-based), with +-20 % jitter. */
export function backoffMs(attempt, { base = BACKOFF_BASE_MS, max = BACKOFF_MAX_MS, random = Math.random } = {}) {
    const raw = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
    return Math.round(raw * (0.8 + 0.4 * random()));
}

/** Will retrying help? false for failures that need a person (token, intents, configuration). */
export function isTransient(error) {
    const code = error?.code;
    const msg = String(error?.message || error || '');
    if (code === 4004 || code === 4014 || code === 'TokenInvalid' || code === 'DisallowedIntents') return false;
    if (/invalid token|disallowed intent|decryption failed|no assigned guilds|already logging in|session held by/i.test(msg)) return false;
    return true;
}

/**
 * @param {object} deps
 * @param {(botId: string) => Promise<object>} deps.relogin  destroy + log the bot in again; resolves the new client
 * @param {() => Map<string, object>} deps.clients          botManager.clients
 * @param {string} [deps.defaultBotId]
 */
export function createSupervisor({ relogin, clients, defaultBotId = 'default', log = console, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, enabled = () => process.env.CF_BOT_SUPERVISOR === '1', random = Math.random } = {}) {
    const state = new Map();   // botId -> { notReadySince, attempt, timer, nextAt, lastError, restarts, givenUp }
    let probeTimer = null;
    const st = (id) => { if (!state.has(id)) state.set(id, { notReadySince: 0, attempt: 0, timer: null, nextAt: 0, lastError: null, restarts: 0, givenUp: false }); return state.get(id); };

    function schedule(botId, reason) {
        const s = st(botId);
        if (s.timer || !enabled()) return false;
        s.attempt += 1;
        const delay = backoffMs(s.attempt, { random });
        s.nextAt = now() + delay;
        s.lastError = String(reason || '').slice(0, 200);
        log.warn?.(`[BotSupervisor] ${botId}: ${s.lastError}; logging in again in ${Math.round(delay / 1000)} s (attempt ${s.attempt})`);
        s.timer = setTimer(async () => {
            s.timer = null; s.nextAt = 0;
            try {
                await relogin(botId);
                s.restarts += 1;
                s.notReadySince = 0;
                log.info?.(`[BotSupervisor] ${botId}: logged in again (attempt ${s.attempt})`);
                s.attempt = 0;
            } catch (err) {
                if (!isTransient(err)) {
                    s.givenUp = true; s.lastError = String(err.message || err).slice(0, 200);
                    log.error?.(`[BotSupervisor] ${botId}: not retrying (${s.lastError})`);
                    return;
                }
                schedule(botId, `login failed again: ${err.message}`);
            }
        }, delay);
        s.timer?.unref?.();
        return true;
    }

    /** Watch a client that logged in: invalidated sessions and long not-ready spells trigger a re-login. */
    function watch(client) {
        const id = client?.botId;
        if (!id || id === defaultBotId) return;
        const s = st(id);
        s.givenUp = false; s.notReadySince = 0;
        client.once?.('invalidated', () => schedule(id, 'session invalidated'));
    }

    /** A custom bot failed to start. Transient failures are retried; the rest are left alone. */
    function onStartFailure(botId, error) {
        if (!botId || botId === defaultBotId) return false;
        if (!isTransient(error)) { st(botId).givenUp = true; st(botId).lastError = String(error?.message || error).slice(0, 200); return false; }
        return schedule(botId, `start failed: ${error?.message || error}`);
    }

    /** One probe pass (exported for tests): a watched bot not ready for STUCK_MS is logged in again. */
    function probe() {
        const t = now();
        for (const [id, client] of clients()) {
            if (id === defaultBotId) continue;
            const s = st(id);
            if (client.isReady?.()) { s.notReadySince = 0; continue; }
            if (!s.notReadySince) { s.notReadySince = t; continue; }
            if (t - s.notReadySince >= STUCK_MS && !s.timer && !s.givenUp) schedule(id, `not connected for ${Math.round((t - s.notReadySince) / 60000)} min`);
        }
    }

    function start() {
        if (probeTimer || !enabled()) return;
        probeTimer = setInterval(probe, PROBE_MS);
        probeTimer.unref?.();
        log.info?.('[BotSupervisor] on: probing custom bots every 60 s');
    }
    function stop() { if (probeTimer) clearInterval(probeTimer); probeTimer = null; for (const s of state.values()) { if (s.timer) clearTimer(s.timer); s.timer = null; } }

    /** Health summary (counts and ids only; no names or errors in public output). */
    function summary() {
        const retrying = [...state.entries()].filter(([, s]) => s.timer).map(([id, s]) => ({ id, attempt: s.attempt, nextAt: new Date(s.nextAt).toISOString() }));
        return {
            enabled: enabled(),
            retrying: retrying.length,
            givenUp: [...state.values()].filter((s) => s.givenUp).length,
            restarts: [...state.values()].reduce((n, s) => n + s.restarts, 0),
            retryingBots: retrying,
        };
    }

    return { watch, onStartFailure, probe, start, stop, summary, state };
}
