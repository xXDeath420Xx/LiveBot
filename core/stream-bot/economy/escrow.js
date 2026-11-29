/*
 * Stream bot Wave G (gap #56): points held while a bet is open, then committed (kept) or released (given back).
 *
 *   createEscrow({ estore, viewersRef, logger })
 *     available()                                  the holds table exists (migration 510) and viewer points run
 *     hold(profileId, ev | viewerRow, amount, { kind, ref, note }) → { ok, holdId, balance } | { ok: false, error, balance }
 *     commit(profileId, holdId)                    the points stay taken (a lost bet, or the stake of a bet that paid out)
 *     release(profileId, holdId, note)             the points go back (cancelled, refunded); a second release does nothing
 *     recover()                                    at start-up: every hold still open was cut off by the restart; give it back
 *
 * hooks.js economyHooks.escrow is set to it on attach, so the older games (heists, raffles, auctions, duels) hold their stakes
 * too once the table exists; while it is not there they keep checking the balance when a bet is made and settle at the end.
 *
 * Loyalty points only. YouTube records never hold points (YouTube API policy III.F.3.c: they have none to spend).
 */

export function createEscrow({ estore, viewersRef, logger = null } = {}) {
    const log = (level, msg, meta) => { try { logger?.[level]?.(`[StreamBotEscrow] ${msg}`, meta); } catch { /* ignore */ } };
    const svc = () => viewersRef?.current?.service || null;
    const mine = new Set();   // holds this process made: recover() never touches them (a bet placed while it runs at start-up)
    let ok = false;
    async function available() {
        if (!estore) return false;
        ok = !!(svc() && await estore.available().catch(() => false));
        return ok;
    }
    async function viewerOf(profileId, who) {
        if (who && typeof who === 'object' && 'id' in who && 'platform' in who && !('user' in who)) return who;   // a viewer row
        return svc()?.ensureViewer(profileId, who) || null;
    }
    return {
        available,
        async hold(profileId, who, amount, { kind = 'bet', ref = null, note = null, actor = null } = {}) {
            if (!(await available())) return { ok: false, error: 'unavailable' };
            const row = await viewerOf(profileId, who);
            if (!row) return { ok: false, error: 'no_viewer' };
            if (row.platform === 'youtube') return { ok: false, error: 'youtube', balance: 0 };
            const h = await estore.hold(profileId, row.id, amount, { kind, ref, note, actor });
            if (h?.ok) { if (mine.size > 100_000) mine.clear(); mine.add(Number(h.holdId)); }
            return h;
        },
        async commit(profileId, holdId) { return holdId ? estore.commit(profileId, holdId) : false; },
        async release(profileId, holdId, note = null) {
            if (!holdId) return { ok: false, error: 'no_hold' };
            try { return await estore.release(profileId, holdId, { note }); } catch (err) { log('warn', 'release failed', { profileId, holdId, error: err?.message }); return { ok: false, error: 'failed' }; }
        },
        async recover() {
            if (!estore || !(await estore.available().catch(() => false))) return 0;
            let n = 0;
            for (const h of await estore.openHolds()) {
                if (mine.has(Number(h.id))) continue;
                const r = await estore.release(h.profileId, h.id, { note: `Given back after a restart: ${h.kind}` }).catch(() => null);
                if (r?.ok) n++;
            }
            return n;
        },
    };
}

export default { createEscrow };
