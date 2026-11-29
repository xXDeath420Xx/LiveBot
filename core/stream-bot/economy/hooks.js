/*
 * Stream bot Wave G: what the older features reach of the economy, once it is attached (core/stream-bot/economy/index.js).
 *
 *   economyHooks.escrow      points held for open bets (escrow.js). The heists, raffles, auctions and duels of the community and
 *                            wave 3 games hold their stakes with it when it is set and its table exists; while it is null they
 *                            work as before (balance checked when the bet is made, paid at the end).
 *   economyHooks.inventory   store items delivered to an inventory or by hand (inventory.js deliver()), used by the loyalty store.
 * No imports, so the community and wave 3 modules can read it without loading the economy.
 */
export const economyHooks = { escrow: null, inventory: null };

/** The escrow when it can hold points right now, else null. */
export async function liveEscrow() {
    const e = economyHooks.escrow;
    if (!e) return null;
    try { return (await e.available()) ? e : null; } catch { return null; }
}

export default { economyHooks, liveEscrow };
