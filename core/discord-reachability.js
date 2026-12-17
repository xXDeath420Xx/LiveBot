/**
 * Wait for Discord's API to answer before the default bot logs in (H-871).
 *
 * A failed client.login() leaves discord.js 14's WebSocketManager permanently `destroyed`
 * (it then never reconnects), so the same client cannot simply try again, and a failed
 * default-bot login exits the process. During a network wobble that became a restart loop:
 * on 2026-12-16 the default bot tried at 22:09:19, :33, :49 and 22:10:09, each failing with a
 * connect timeout to discord.com and costing a full restart, before 22:10:20 got through.
 *
 * This costs one unauthenticated GET /gateway per try (no token, no rate-limit bucket), and the
 * real login only starts once Discord answers. After REACH_GIVE_UP_MS it logs in anyway, so a
 * check that is wrong can delay a login but never prevent one.
 */
export const REACH_URL = 'https://discord.com/api/v10/gateway';
export const REACH_TIMEOUT_MS = 10_000;
export const REACH_BASE_MS = 5_000;
export const REACH_MAX_DELAY_MS = 60_000;
export const REACH_GIVE_UP_MS = 10 * 60_000;

/** Delay before the next try after try number `attempt` (1-based): 5 s, 10 s, 20 s, 40 s, then 60 s. */
export function reachDelayMs(attempt) {
    return Math.min(REACH_MAX_DELAY_MS, REACH_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

/**
 * @returns {Promise<{ok: boolean, attempts: number}>} ok false = gave up after giveUpMs.
 */
export async function waitForDiscord({
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = Date.now,
    log = console,
    url = REACH_URL,
    giveUpMs = REACH_GIVE_UP_MS,
} = {}) {
    const started = now();
    for (let attempt = 1; ; attempt++) {
        let why;
        try {
            const res = await fetchImpl(url, { signal: AbortSignal.timeout(REACH_TIMEOUT_MS) });
            // Only the status matters; reading the body could hang on the same bad link.
            try { await res.body?.cancel?.(); } catch { /* already closed */ }
            if (res.ok) {
                if (attempt > 1) {
                    log.info?.(`[DiscordReach] Discord answered after ${attempt} tries (${Math.round((now() - started) / 1000)}s)`);
                }
                return { ok: true, attempts: attempt };
            }
            why = `HTTP ${res.status}`;
        } catch (err) {
            why = err?.cause?.code || err?.code || err?.name || String(err?.message || err);
        }
        const waited = now() - started;
        if (waited >= giveUpMs) {
            log.warn?.(`[DiscordReach] Discord still unreachable after ${Math.round(waited / 1000)}s (${why}); logging in anyway`);
            return { ok: false, attempts: attempt };
        }
        const delay = reachDelayMs(attempt);
        log.warn?.(`[DiscordReach] Discord not reachable (${why}); trying again in ${delay / 1000}s (try ${attempt})`);
        await sleep(delay);
    }
}
